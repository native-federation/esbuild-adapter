import type { WatchPort } from '@softarc/native-federation/internal';
import type { EsBuildAdapterConfig } from './adapter-config.contract.js';

export interface EsBuildBuilderOptions {
  workspaceRoot?: string;
  outputPath: string;
  // Defaults to the nearest tsconfig.json or jsconfig.json from the federation config up to the
  // workspace root.
  tsConfig?: string;
  cachePath?: string;
  entryPoints?: string[];
  dev?: boolean;
  watch?: boolean;
  watchLinkedDeps?: boolean;
  watcher?: WatchPort['watch'];
  verbose?: boolean;
  rebuildDelay?: number;
  adapterConfig?: EsBuildAdapterConfig;
}

export interface NormalizedEsBuildBuilderOptions {
  workspaceRoot: string;
  outputPath: string;
  cachePath: string;
  tsConfig?: string;
  entryPoints?: string[];
  dev: boolean;
  watch: boolean;
  watchLinkedDeps: boolean;
  watcher?: WatchPort['watch'];
  verbose: boolean;
  rebuildDelay: number;
  adapterConfig: EsBuildAdapterConfig;
}
