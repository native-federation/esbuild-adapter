import * as path from 'path';
import { federationBuilder, type FederationInfo } from '@softarc/native-federation';
import {
  AbortedError,
  createNfWatcher,
  linkedSharedDirs,
  logger,
  RebuildQueue,
  setLogLevel,
  sharedMappingDirs,
  syncNfFileWatcher,
  type NfFileWatcher,
} from '@softarc/native-federation/internal';
import { typescriptAnalyzer } from '@softarc/native-federation-typescript-analyzer';

import type {
  EsBuildBuilderOptions,
  NormalizedEsBuildBuilderOptions,
} from '../domain/builder-config.contract.js';
import { createEsBuildAdapter } from './esbuild-adapter.js';
import { normalizeBuilderOptions } from './normalize-options.js';
import { tsConfigFiles } from '../utils/tsconfig-files.js';
import { createChangeFilter, hasNodeModules, withoutWorkspaceRoot } from '../utils/watch-filter.js';

export interface EsBuildBuilder {
  federationInfo: FederationInfo;
  externals: string[];
  options: NormalizedEsBuildBuilderOptions;
  close(): Promise<void>;
}

export async function runEsBuildBuilder(
  federationConfigPath: string,
  rawOptions: EsBuildBuilderOptions
): Promise<EsBuildBuilder> {
  const options = normalizeBuilderOptions(rawOptions, federationConfigPath);
  setLogLevel(options.verbose ? 'verbose' : 'info');

  const { workspaceRoot, dev, tsConfig } = options;
  if (!tsConfig) {
    logger.warn(
      'No tsconfig.json or jsconfig.json found from the federation config up to the workspace ' +
        "root, so path aliases and compiler options such as 'jsx' are not applied. Set 'tsConfig' " +
        'if the project has one.'
    );
  }

  const fb = await federationBuilder.init({
    options: {
      workspaceRoot,
      outputPath: options.outputPath,
      federationConfig: federationConfigPath,
      entryPoints: options.entryPoints,
      dev,
      cacheRoot: options.cachePath,
      analyzer: typescriptAnalyzer({ tsConfig }),
    },
    adapter: createEsBuildAdapter(options.adapterConfig, { workspaceRoot, dev, tsConfig }),
  });
  const externals = [...fb.bareImports];

  const firstBuild = async (watcher?: NfFileWatcher) => {
    try {
      await fb.build({ watcher });
    } catch (error) {
      logger.error(messageOf(error));
      await watcher?.close();
      await fb.close();
      throw error;
    }
  };

  if (!options.watch) {
    await firstBuild();
    return { federationInfo: fb.federationInfo, externals, options, close: () => fb.close() };
  }

  const configFiles = new Set(tsConfig ? tsConfigFiles(tsConfig) : []);
  const linkedDirs = linkedSharedDirs(fb.config);
  if (linkedDirs.length && !options.watchLinkedDeps) {
    logger.notice(
      `Shared packages linked from ${linkedDirs.join(', ')} are not watched. Set ` +
        "'watchLinkedDeps' to rebuild when they change."
    );
  }
  const isIgnored = createChangeFilter({
    workspaceRoot,
    outputPath: options.outputPath,
    cachePath: options.cachePath,
  });

  const rebuildQueue = new RebuildQueue();
  const pendingChanges = new Set<string>();
  let lastRebuild: Promise<unknown> = Promise.resolve();
  let closing: Promise<void> | undefined;
  let started = false;
  let closed = false;

  const watcher: NfFileWatcher = createNfWatcher({
    watch: options.watcher,
    onChange: changedPath => {
      if (closed || isIgnored(changedPath)) return;
      pendingChanges.add(changedPath);
      if (started) lastRebuild = rebuildQueue.track(rebuild);
    },
  });
  const syncWatcher = () =>
    syncNfFileWatcher(watcher, fb.inputs, options.watchLinkedDeps ? linkedDirs : []);

  // Before the first build, so a save during it isn't lost. The folders also cover files created
  // later on; the files themselves are for one whose folder isn't watched.
  const exposed = Object.values(fb.config.exposes).map(({ file }) =>
    path.resolve(workspaceRoot, file)
  );
  const exposedDirs = exposed.map(file => path.dirname(file)).filter(dir => !hasNodeModules(dir));
  const sourceDirs = [...sharedMappingDirs(fb.config), ...exposedDirs];
  watcher.addPaths([...withoutWorkspaceRoot(sourceDirs, workspaceRoot), ...exposed]);
  await firstBuild(watcher);
  syncWatcher();
  started = true;
  if (pendingChanges.size > 0) lastRebuild = rebuildQueue.track(rebuild);

  async function rebuild(signal: AbortSignal) {
    let files: string[] = [];
    try {
      await abortableDelay(Math.max(10, options.rebuildDelay), signal);
      // A rebuild queued behind one that close() aborted gets a fresh, unaborted signal.
      if (closed || signal.aborted) throw new AbortedError('[builder] Aborted before rebuild');

      files = [...pendingChanges];
      pendingChanges.clear();
      watcher.clear();

      if (files.some(file => configFiles.has(path.resolve(file)))) {
        logger.warn('The tsconfig changed. Restart the build to apply it.');
      }

      await fb.build({ modifiedFiles: files, signal, watcher });

      syncWatcher();
      logger.info('Federation rebuild done.');
      return { success: true };
    } catch (error) {
      // Only a successful rebuild consumes its changes: core decides from them whether a linked
      // shared package needs re-bundling, so the next rebuild must see them again.
      for (const file of files) pendingChanges.add(file);

      if (error instanceof AbortedError) {
        logger.verbose('Rebuild was canceled: ' + error.message);
        return { success: false, cancelled: true };
      }
      logger.error(`Federation rebuild failed: ${messageOf(error)}`);
      if (options.verbose) console.error(error);
      return { success: false };
    }
  }

  return {
    get federationInfo() {
      return fb.federationInfo;
    },
    externals,
    options,
    close() {
      closing ??= (async () => {
        closed = true;
        rebuildQueue.dispose();
        await lastRebuild;
        await watcher.close();
        await fb.close();
      })();
      return closing;
    },
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout);
        reject(new AbortedError('[builder] Debounce canceled'));
      },
      { once: true }
    );
  });
}
