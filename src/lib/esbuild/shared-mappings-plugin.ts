import type { Plugin, PluginBuild } from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import {
  createMappingImportResolver,
  type PathToImport,
} from '@softarc/native-federation/internal';

// esbuild's `external` only matches the unresolved specifier, so a relative import reaching into
// a mapped lib would otherwise inline a second copy next to the federated one.
export function createSharedMappingsPlugin(sharedMappings: PathToImport): Plugin {
  const resolveMapping = createMappingImportResolver(sharedMappings);

  return {
    name: 'nf-shared-mappings',
    setup(build: PluginBuild) {
      // The context outlives every rebuild, so an edited barrel would keep answering from the
      // export surface cached on the first build.
      build.onStart(() => {
        resolveMapping.reset();
      });

      build.onResolve({ filter: /^[.]/ }, args => {
        const isImport = args.kind === 'import-statement' || args.kind === 'dynamic-import';
        if (!isImport || args.namespace !== 'file') {
          return {};
        }

        // Unresolved: the resolver does its own extension and index resolution.
        const importName = resolveMapping(
          realDir(path.join(args.resolveDir, args.path)),
          realDir(args.importer)
        );

        return importName ? { path: importName, external: true } : {};
      });
    },
  };
}

// The resolver compares real paths, while the specifier may walk through a symlinked dir (and
// with preserveSymlinks so may resolveDir and the importer). Only the dir is realpathed: the
// target file is unresolved.
function realDir(file: string): string {
  try {
    return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
  } catch {
    return file;
  }
}
