import type { ImportKind, Plugin } from 'esbuild';
import { matchesName } from '@softarc/native-federation/internal';

const SCRIPT_IMPORTS = new Set<ImportKind>([
  'import-statement',
  'dynamic-import',
  'require-call',
  'require-resolve',
]);

// Instead of esbuild's `external`, which also covers `@import` and `url()` in a stylesheet: no
// import map resolves a package name there, only a path such as `/assets/*` can stay. Like
// `external`, it goes after the user's plugins.
export function createBareImportsPlugin(bareImports: readonly string[]): Plugin {
  const paths = bareImports.filter(bare => /^[./*]/.test(bare));

  return {
    name: 'nf-bare-imports',
    setup(build) {
      build.onResolve({ filter: /.*/ }, ({ kind, path }) => {
        if (kind === 'entry-point') return undefined;
        const name = withoutTrailingSlash(path);
        const names = SCRIPT_IMPORTS.has(kind) ? bareImports : paths;
        if (!names.some(bare => matchesName(name, bare))) return undefined;
        // The CommonJS plugin took the listed names, and a user plugin what it handles itself.
        const warnings = kind === 'require-call' ? [{ text: requireWarning(name) }] : [];
        return { path: name, external: true, warnings };
      });
    },
  };
}

const requireWarning = (name: string) =>
  `require('${name}') will throw when it runs, as '${name}' is not shared. If the page provides ` +
  `it, add '${name}' to 'externals' in the federation config.`;

// `buffer/` asks for the npm package instead of the builtin; it is published as `buffer`.
export const withoutTrailingSlash = (specifier: string): string =>
  /^[^./].*\/$/.test(specifier) ? specifier.slice(0, -1) : specifier;
