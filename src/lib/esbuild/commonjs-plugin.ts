import type { Plugin, PluginBuild } from 'esbuild';
import { builtinModules, isBuiltin } from 'module';

const NAMESPACE = 'nf-cjs-external';
const ESM_PREFIX = 'esm:';

// esbuild turns a require() of an external into a __require shim that throws in the browser (and
// in ESM output on node). Each such require is routed to a CJS stub that gets the external through
// an ESM stub instead, so the import stays a real top-level import. Files are never converted, so
// everything else keeps esbuild's own CJS interop.
export function createCommonJsPlugin(external: string[], { subpaths = true } = {}): Plugin {
  const matchesExternal = createExternalMatcher(external, { subpaths });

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

      // esbuild externalizes builtins on node without them being listed.
      const isExternal =
        platform === 'node'
          ? (specifier: string) => isBuiltin(specifier) || matchesExternal(specifier)
          : matchesExternal;

      build.onResolve({ filter: /.*/ }, args => {
        if (args.kind !== 'require-call' || !isExternal(args.path)) return undefined;
        return { path: args.path, namespace: NAMESPACE };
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

// Mirrors esbuild's `external` matching: exact names, their subpaths, and `*` wildcards.
export function createExternalMatcher(
  external: string[],
  { subpaths = true } = {}
): (specifier: string) => boolean {
  const names = new Set(external.filter(ext => !ext.includes('*')));
  const wildcards = external
    .filter(ext => ext.includes('*'))
    .map(ext => new RegExp(`^${ext.split('*').map(escapeRegExp).join('.*')}$`));

  return specifier => {
    if (names.has(specifier) || wildcards.some(re => re.test(specifier))) return true;
    if (!subpaths) return false;
    for (let i = specifier.indexOf('/'); i > 0; i = specifier.indexOf('/', i + 1)) {
      if (names.has(specifier.slice(0, i))) return true;
    }
    return false;
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
