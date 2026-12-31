import type { Plugin } from 'esbuild';
import type { MappingImportResolver } from '@softarc/native-federation/domain';

const RESOLVING = Symbol('nf-shared-mappings');

// A relative import reaching into a mapped lib would otherwise inline a second copy next to the
// federated one.
export function createSharedMappingsPlugin(resolveMappingImport: MappingImportResolver): Plugin {
  return {
    name: 'nf-shared-mappings',
    setup(build) {
      build.onResolve({ filter: /^[.]/ }, async args => {
        const { kind, importer, namespace, resolveDir, with: attributes } = args;
        const isImport = kind === 'import-statement' || kind === 'dynamic-import';
        // Nothing, not `{}`: esbuild takes an object as the answer and asks no later plugin.
        if (!isImport || namespace !== 'file' || args.pluginData === RESOLVING) {
          return undefined;
        }

        // Core knows a library by the folder of its entry file, which can lie below the folder an
        // import names (`dist/ui` for `dist/ui/fesm2022/ui.mjs`), so it gets the file itself.
        const found = await build.resolve(args.path, {
          kind,
          importer,
          namespace,
          resolveDir,
          with: attributes,
          pluginData: RESOLVING,
        });
        if (found.errors.length || found.external || found.namespace !== 'file') {
          return undefined;
        }

        const name = resolveMappingImport(found.path, importer);

        return name ? { path: name, external: true } : undefined;
      });
    },
  };
}
