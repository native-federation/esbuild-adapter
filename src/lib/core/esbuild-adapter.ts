import type {
  NFBuildAdapter,
  NFBundleOptions,
  NFBundleResult,
} from '@softarc/native-federation/domain';
import { AbortedError } from '@softarc/native-federation/internal';
import * as esbuild from 'esbuild';
import * as path from 'path';
import type {
  EsBuildAdapterConfig,
  EsBuildAdapterOptions,
} from '../domain/adapter-config.contract.js';
import { sharedBuildOptions, sourceBuildOptions } from '../esbuild/build-options.js';
import { bundleInputs, classifyOutputs, entryStylesheets } from '../esbuild/bundle-result.js';
import { resolveAdapterConfig } from '../esbuild/resolve-config.js';
import { createSharedCacheKey } from '../esbuild/shared-cache-key.js';
import { recordWatchFiles } from '../esbuild/watch-files.js';
import { tsConfigFiles } from '../utils/tsconfig-files.js';
import { writeResult } from '../utils/write-result.js';

interface CachedContext {
  ctx: esbuild.BuildContext;
  outNames: string[];
  hashStylesheets: boolean;
  outdir: string;
  watchFiles: Set<string>;
}

export function createEsBuildAdapter(
  config: EsBuildAdapterConfig,
  options: EsBuildAdapterOptions
): NFBuildAdapter {
  const workspaceRoot = path.resolve(options.workspaceRoot);
  const tsConfig = options.tsConfig && path.resolve(workspaceRoot, options.tsConfig);
  const resolved = resolveAdapterConfig(config);
  const configFiles = tsConfig ? tsConfigFiles(tsConfig) : [];
  const contexts = new Map<string, CachedContext>();
  let generation = 0;

  // Leaves the esbuild service running: stopping it would break every other context in the process.
  const dispose = async (name?: string): Promise<void> => {
    if (name === undefined) generation++;
    const names = name === undefined ? [...contexts.keys()] : [name];
    await Promise.all(
      names.map(async n => {
        const entry = contexts.get(n);
        contexts.delete(n);
        await entry?.ctx.dispose();
      })
    );
  };

  const setup = async (name: string, request: NFBundleOptions): Promise<void> => {
    const startedIn = generation;
    // A context left over from a failed build was set up with options that may be stale.
    await dispose(name);

    const buildOptionsFor = request.kind === 'shared' ? sharedBuildOptions : sourceBuildOptions;
    const buildOptions = buildOptionsFor(request, resolved, {
      ...options,
      workspaceRoot,
      tsConfig,
    });

    const watchFiles = new Set<string>();
    const ctx = await esbuild.context({
      ...buildOptions,
      plugins: recordWatchFiles(buildOptions.plugins ?? [], file =>
        watchFiles.add(path.resolve(workspaceRoot, file))
      ),
    });
    // A host may dispose() while setup is in flight; a context created after that would never be
    // disposed and keep the process alive.
    if (generation !== startedIn) {
      await ctx.dispose();
      throw new AbortedError('[setup] Adapter disposed during setup');
    }

    contexts.set(name, {
      ctx,
      outNames: request.entryPoints.map(ep => ep.outName),
      hashStylesheets: request.kind !== 'shared' && !options.dev,
      outdir: request.outdir,
      watchFiles,
    });
  };

  const build = async (
    name: string,
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<NFBundleResult> => {
    const bundle = contexts.get(name);
    if (!bundle) {
      throw new Error(`No context found for build "${name}". Call setup() first.`);
    }
    if (signal?.aborted) {
      throw new AbortedError('[build] Aborted before rebuild');
    }

    const cancel = () => void bundle.ctx.cancel().catch(() => undefined);
    signal?.addEventListener('abort', cancel, { once: true });

    let result: esbuild.BuildResult;
    try {
      result = await bundle.ctx.rebuild();
    } catch (error) {
      throw signal?.aborted ? new AbortedError('[build] esbuild rebuild was canceled') : error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
    if (signal?.aborted) {
      throw new AbortedError('[build] Aborted after rebuild');
    }

    const metafile = result.metafile!;
    const inputs = [...bundleInputs(metafile, workspaceRoot), ...bundle.watchFiles, ...configFiles];
    return {
      outputs: writeResult(
        result.outputFiles ?? [],
        bundle.outdir,
        classifyOutputs(metafile, bundle.outNames),
        bundle.hashStylesheets ? entryStylesheets(metafile) : undefined
      ),
      inputs: [...new Set(inputs)],
    };
  };

  return {
    sharedCacheKey: createSharedCacheKey(resolved, options.dev ?? false),
    setup,
    build,
    dispose,
  };
}
