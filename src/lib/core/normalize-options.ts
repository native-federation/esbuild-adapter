import * as fs from 'fs';
import * as path from 'path';
import type {
  EsBuildBuilderOptions,
  NormalizedEsBuildBuilderOptions,
} from '../domain/builder-config.contract.js';
import { getDefaultCachePath, toDiskCase } from '@softarc/native-federation/internal';

export function normalizeBuilderOptions(
  options: EsBuildBuilderOptions
): NormalizedEsBuildBuilderOptions {
  if (!options.outputPath) {
    throw new Error('[esbuild-builder] outputPath is required');
  }

  const workspaceRoot = toDiskCase(
    options.workspaceRoot ? path.resolve(process.cwd(), options.workspaceRoot) : process.cwd()
  );

  const tsConfig = options.tsConfig
    ? path.resolve(workspaceRoot, options.tsConfig)
    : defaultTsConfig(workspaceRoot);
  const cachePath = options.cachePath
    ? path.resolve(workspaceRoot, options.cachePath)
    : getDefaultCachePath(workspaceRoot);
  assertNotAboveWorkspaceRoot(cachePath, workspaceRoot);

  return {
    workspaceRoot,
    outputPath: options.outputPath,
    tsConfig,
    cachePath,
    projectName: options.projectName,
    entryPoints: options.entryPoints,
    packageJson: options.packageJson,
    dev: !!options.dev,
    watch: !!options.watch,
    watchLinkedDeps: options.watchLinkedDeps === true,
    watcher: options.watcher,
    verbose: !!options.verbose,
    rebuildDelay: options.rebuildDelay ?? 50,
    cacheExternalArtifacts: options.cacheExternalArtifacts !== false,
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

// Without one, esbuild finds the nearest tsconfig per file; an explicit path must exist.
function defaultTsConfig(workspaceRoot: string): string | undefined {
  const tsConfig = path.join(workspaceRoot, 'tsconfig.json');
  return fs.existsSync(tsConfig) ? tsConfig : undefined;
}
