import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import type { SharedCacheKey } from '@softarc/native-federation/domain';
import type { ResolvedAdapterConfig } from './resolve-config.js';
import { sharedPackageOptions } from './build-options.js';

export interface KeyedVersions {
  adapter: string;
  esbuild: string;
}

export function readKeyedVersions(): KeyedVersions {
  const require = createRequire(import.meta.url);
  // Self-reference through our own `exports`, so it doesn't depend on this file's location.
  const pkg = require('@softarc/native-federation-esbuild/package.json') as {
    name: string;
    version: string;
  };

  return {
    adapter: `${pkg.name}@${pkg.version}`,
    esbuild: esbuild.version,
  };
}

// Keyed on the adapter-derived npm bundle options, so any new option reaches the key by default.
// They include the adapter's own `dev`, which core can't see when it differs from its own. Plugins are reduced to their name: the rest is behaviour or per-process state.
export function createSharedCacheKey(
  config: ResolvedAdapterConfig,
  dev: boolean,
  versions: KeyedVersions = readKeyedVersions()
): SharedCacheKey {
  const { plugins, fileReplacements, ...options } = sharedPackageOptions(config, dev);
  const build = stableStringify({
    ...options,
    plugins: plugins.map(p => p.name),
    // As entries: their order decides which replacement wins, and stableStringify sorts keys.
    fileReplacements: Object.entries(fileReplacements),
  });

  return {
    adapter: versions.adapter,
    options: { esbuild: versions.esbuild, build },
  };
}

function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map(key => [key, sortKeys((value as Record<string, unknown>)[key])])
  );
}
