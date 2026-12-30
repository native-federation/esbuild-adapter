import type { Plugin, PluginBuild } from 'esbuild';
import { builtinModules, isBuiltin } from 'module';
import { matchesName } from '@softarc/native-federation/internal';
import { withoutTrailingSlash } from './bare-imports-plugin.js';

const NAMESPACE = 'nf-cjs-external';
const ESM_PREFIX = 'esm:';

// esbuild turns a require() of an external into a __require shim that throws in the browser (and
// in ESM output on node). Each such require is routed to a CJS stub that gets the external through
// an ESM stub instead, so the import stays a real top-level import. Files are never converted, so
// everything else keeps esbuild's own CJS interop.
export function createCommonJsPlugin(bareImports: readonly string[]): Plugin {
  // Not the subpaths of a name: an import of one that isn't shared would keep the whole file from
  // loading, also when the require() is optional.
  const isListed = (name: string) =>
    bareImports.some(bare => (bare.includes('*') ? matchesName(name, bare) : name === bare));

  return {
    name: 'commonjs',
    setup(build) {
      const { format, platform } = build.initialOptions;
      if (format !== 'esm') return;

      registerStubs(build);
      if (platform === 'node') {
        // esbuild doesn't know `readline/promises` and `inspector/promises`. Not resolved as
        // external in a hook: a user plugin may still redirect the import.
        const subpathBuiltins = builtinModules.filter(name => name.includes('/'));
        build.initialOptions.external = [
          ...(build.initialOptions.external ?? []),
          ...subpathBuiltins,
        ];
      }

      build.onResolve({ filter: /.*/ }, ({ kind, path }) => {
        if (kind !== 'require-call') return undefined;
        const name = withoutTrailingSlash(path);
        // esbuild externalizes builtins on node without them being listed.
        if (isListed(name) || (platform === 'node' && isBuiltin(path))) {
          return { path: name, namespace: NAMESPACE };
        }
        if (!bareImports.some(bare => matchesName(name, bare))) return undefined;
        const text =
          `require('${name}') will throw when it runs, as '${name}' is not shared. If the page ` +
          `provides it, add '${name}' to 'externals' in the federation config.`;
        return { path: name, external: true, warnings: [{ text }] };
      });
    },
  };
}

// For when createCommonJsPlugin runs after user plugins: their hooks would otherwise get the stubs.
export function createCommonJsStubsPlugin(): Plugin {
  return { name: 'commonjs-stubs', setup: registerStubs };
}

function registerStubs(build: PluginBuild): void {
  build.onResolve({ filter: new RegExp(`^${ESM_PREFIX}`), namespace: NAMESPACE }, args => ({
    path: args.path,
    namespace: NAMESPACE,
  }));

  build.onLoad({ filter: /.*/, namespace: NAMESPACE }, args => {
    if (args.path.startsWith(ESM_PREFIX)) {
      const specifier = JSON.stringify(args.path.slice(ESM_PREFIX.length));
      return { contents: `import * as ns from ${specifier};\nexport { ns };\n`, loader: 'js' };
    }
    return {
      contents: `module.exports = (${TO_MODULE_EXPORTS})(require(${JSON.stringify(ESM_PREFIX + args.path)}).ns);\n`,
      loader: 'js',
    };
  });
}

// Core's synthesized CJS entries export `default` (the real module.exports) plus each of its keys
// as a named export; CJS callers get that default back. Names are compared because a package may
// change a property after it loaded, values because a named export may be an inherited property.
// Any other namespace with a default is marked as __esModule for compiled callers, through getters
// so its exports stay live. That includes a primitive default, which may be an ES module's.
const TO_MODULE_EXPORTS = `function (ns) {
  // Node's own name for what a require() returns, on the CommonJS files it loads itself.
  if ('module.exports' in ns) return ns['module.exports'];
  if (!('default' in ns)) return ns;
  var value = Object(ns.default);
  var names = Object.keys(value);
  var isCommonJs = value === ns.default && Object.keys(ns).every(function (key) {
    return key === 'default' || names.includes(key) || ns[key] === undefined || ns[key] === value[key];
  });
  if (isCommonJs) return value;
  if ('__esModule' in ns) return ns;
  return Object.keys(ns).reduce(function (result, key) {
    return Object.defineProperty(result, key, { enumerable: true, get: function () { return ns[key]; } });
  }, Object.defineProperty({}, '__esModule', { value: true }));
}`;
