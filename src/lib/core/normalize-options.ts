import * as fs from 'fs';
import * as path from 'path';
import type {
  EsBuildBuilderOptions,
  NormalizedEsBuildBuilderOptions,
} from '../domain/builder-config.contract.js';
import { getDefaultCachePath, isUnderDir, toDiskCase } from '@softarc/native-federation/internal';

export function normalizeBuilderOptions(
  options: EsBuildBuilderOptions,
  federationConfig?: string
): NormalizedEsBuildBuilderOptions {
  assertNoRemovedOptions(options);
  if (!options.outputPath) {
    throw new Error('[esbuild-builder] outputPath is required');
  }

  const workspaceRoot = toDiskCase(
    options.workspaceRoot ? path.resolve(process.cwd(), options.workspaceRoot) : process.cwd()
  );

  const tsConfig = options.tsConfig
    ? path.resolve(workspaceRoot, options.tsConfig)
    : nearestTsConfig(
        workspaceRoot,
        path.dirname(path.resolve(workspaceRoot, federationConfig ?? 'federation.config.mjs'))
      );
  const cachePath = options.cachePath
    ? path.resolve(workspaceRoot, options.cachePath)
    : getDefaultCachePath(workspaceRoot);
  assertNotAboveWorkspaceRoot(cachePath, workspaceRoot);

  return {
    workspaceRoot,
    outputPath: options.outputPath,
    tsConfig,
    cachePath,
    entryPoints: options.entryPoints,
    dev: !!options.dev,
    watch: !!options.watch,
    watchLinkedDeps: options.watchLinkedDeps === true,
    watcher: options.watcher,
    verbose: !!options.verbose,
    rebuildDelay: options.rebuildDelay ?? 50,
    adapterConfig: options.adapterConfig ?? { plugins: [] },
  };
}

// Core empties `<cachePath>/<name>` when its version changes, which could be a source folder.
function assertNotAboveWorkspaceRoot(cachePath: string, workspaceRoot: string): void {
  const toRoot = path.relative(toDiskCase(cachePath), workspaceRoot);
  if (toRoot.split(path.sep)[0] === '..' || path.isAbsolute(toRoot)) return;
  throw new Error(
    `[esbuild-builder] cachePath "${cachePath}" contains the workspace root. ` +
      'Point it at a dedicated folder, e.g. ".cache/native-federation".'
  );
}

// An explicit path must exist, so a default is only given when there is one.
function nearestTsConfig(workspaceRoot: string, configDir: string): string | undefined {
  let dir = isUnderDir(configDir, workspaceRoot) ? configDir : workspaceRoot;
  while (true) {
    const found = ['tsconfig.json', 'jsconfig.json']
      .map(name => path.join(dir, name))
      .find(file => fs.existsSync(file));
    if (found || dir === workspaceRoot) return found;
    dir = path.dirname(dir);
  }
}

const REMOVED_OPTIONS = {
  projectName: "set 'name' in the federation config",
  packageJson: "pass the file to fromPackageJson('<file>') in the federation config",
  cacheExternalArtifacts: 'delete the cache folder to rebuild the shared packages',
};

// Build scripts are often plain JavaScript, where no type error points these out.
function assertNoRemovedOptions(options: object): void {
  for (const [name, instead] of Object.entries(REMOVED_OPTIONS)) {
    if ((options as Record<string, unknown>)[name] === undefined) continue;
    throw new Error(`[esbuild-builder] '${name}' was removed in v5: ${instead}.`);
  }
}
