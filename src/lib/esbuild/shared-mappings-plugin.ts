import type { Plugin } from 'esbuild';
import * as path from 'path';
import type { MappingImportResolver } from '@softarc/native-federation/domain';

// A relative import reaching into a mapped lib would otherwise inline a second copy next to the
// federated one.
export function createSharedMappingsPlugin(resolveMappingImport: MappingImportResolver): Plugin {
  return {
    name: 'nf-shared-mappings',
    setup(build) {
      build.onResolve({ filter: /^[.]/ }, args => {
        const isImport = args.kind === 'import-statement' || args.kind === 'dynamic-import';
        if (!isImport || args.namespace !== 'file') {
          return {};
        }

        // Unresolved: the resolver does its own extension and index resolution.
        const name = resolveMappingImport(path.join(args.resolveDir, args.path), args.importer);

        return name ? { path: name, external: true } : {};
      });
    },
  };
}
