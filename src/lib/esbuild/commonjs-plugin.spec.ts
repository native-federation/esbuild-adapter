import { execFileSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as url from 'url';
import { createCommonJsPlugin } from './commonjs-plugin.js';

/**
 * Fake packages in a throwaway node_modules:
 *
 * - `fake-react` is plain CJS and is shared, so it's external in every build below.
 * - `fake-dom` requires `fake-react`, like react-dom does. esbuild alone turns that into a
 *   `__require("fake-react")` shim that throws in the browser.
 * - `chain` is the shape that broke when only some files were converted: the entry requires
 *   `./a.js`, which requires none of the externals but does require `./b.js`, which requires
 *   `fake-react`.
 * - `umd-sniff` is a minimal copy of quill-delta's Delta.js: named `exports.*` plus a trailing
 *   `typeof module === 'object'` block that chialab mistook for UMD (angular-adapter #108).
 * - `consumer` is ESM and imports a named export from `umd-sniff`, as quill does.
 * - `esm-default` and `esm-mixed` are ESM externals: one only has a default export (a shared CJS
 *   package with synthesizeCjsExports off), the other has a default next to unrelated named ones.
 * - `node-cjs` requires builtins, which esbuild only externalizes implicitly on `platform: 'node'`.
 */
let ws: string;

function write(relative: string, contents: string): void {
  const file = path.join(ws, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

function pkg(name: string, main: string, source: string, type?: string): void {
  write(`node_modules/${name}/package.json`, JSON.stringify({ name, main, type }));
  write(`node_modules/${name}/${main}`, source);
}

const entry = (name: string, main = 'index.js') => path.join(ws, 'node_modules', name, main);

const EXTERNAL = ['fake-react', 'esm-default', 'esm-mixed'];

beforeAll(() => {
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-commonjs-')));

  pkg('fake-react', 'index.js', 'exports.createElement = function () { return "element"; };\n');
  pkg(
    'fake-dom',
    'index.js',
    'var React = require("fake-react");\nexports.render = function () { return React.createElement(); };\n'
  );
  pkg(
    'chain',
    'index.js',
    'var a = require("./a.js");\nexports.run = function () { return a(); };\n'
  );
  write(
    'node_modules/chain/a.js',
    'var b = require("./b.js");\nmodule.exports = function () { return b(); };\n'
  );
  write(
    'node_modules/chain/b.js',
    'var React = require("fake-react");\nmodule.exports = function () { return React.createElement(); };\n'
  );
  pkg(
    'umd-sniff',
    'index.js',
    [
      '"use strict";',
      'Object.defineProperty(exports, "__esModule", { value: true });',
      'exports.Helper = void 0;',
      'exports.Helper = 42;',
      'class Thing {}',
      'exports.default = Thing;',
      "if (typeof module === 'object') {",
      '  module.exports = Thing;',
      '  module.exports.default = Thing;',
      '}',
      '',
    ].join('\n')
  );
  pkg(
    'consumer',
    'index.mjs',
    'import Thing, { Helper } from "umd-sniff";\nexport { Thing, Helper };\n'
  );
  pkg('esm-default', 'index.js', 'export default { value: "default" };\n', 'module');
  pkg(
    'esm-mixed',
    'index.js',
    'export default { other: "default" };\nexport const other = "named";\n',
    'module'
  );
  pkg(
    'requires-esm',
    'index.js',
    'exports.fromDefault = require("esm-default").value;\nexports.mixed = require("esm-mixed");\n'
  );
  pkg(
    'node-cjs',
    'index.js',
    'var fs = require("fs");\nvar path = require("node:path");\nexports.read = function () { return [fs, path]; };\n'
  );
});

afterAll(() => fs.rmSync(ws, { recursive: true, force: true }));

async function bundle(
  entryPoints: string[],
  plugins: esbuild.Plugin[],
  options: esbuild.BuildOptions = {}
): Promise<string> {
  const result = await esbuild.build({
    entryPoints,
    external: EXTERNAL,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    ...options,
    write: false,
    outdir: path.join(ws, 'out'),
    logLevel: 'silent',
    plugins,
  });
  return result.outputFiles.map(file => file.text).join('\n');
}

// Writes the bundle next to the fake node_modules so its external imports resolve, then runs it.
async function run(entryPoint: string): Promise<Record<string, unknown>> {
  const code = await bundle([entryPoint], [createCommonJsPlugin(EXTERNAL)]);
  const file = path.join(ws, `out-${path.basename(path.dirname(entryPoint))}.mjs`);
  fs.writeFileSync(file, code);
  return import(/* @vite-ignore */ url.pathToFileURL(file).href);
}

describe('createCommonJsPlugin', () => {
  it('turns a require() of an external into an import', async () => {
    const code = await bundle([entry('fake-dom')], [createCommonJsPlugin(EXTERNAL)]);

    expect(code).toMatch(/import \* as \w+ from "fake-react"/);
    expect(code).not.toContain('__require("fake-react")');
  });

  it('hands a CJS caller the module.exports of a CJS external', async () => {
    const mod = await run(entry('fake-dom'));

    expect((mod['default'] as { render(): string }).render()).toBe('element');
  });

  it('keeps plain CJS requires working between files of a package', async () => {
    const mod = await run(entry('chain'));

    expect((mod['default'] as { run(): string }).run()).toBe('element');
  });

  it('unwraps the default of an ES module external only when it is all there is', async () => {
    const mod = (await run(entry('requires-esm')))['default'] as Record<string, unknown>;

    expect(mod['fromDefault']).toBe('default');
    // Its default has the names of all other exports, just like a CJS package that changed `other`
    // after it loaded. The two can't be told apart, so both give the default.
    expect(mod['mixed']).toEqual({ other: 'default' });
  });

  it('keeps the named exports of a module chialab would mistake for UMD', async () => {
    const code = await bundle([entry('consumer', 'index.mjs')], [createCommonJsPlugin(EXTERNAL)]);

    expect(code).toMatch(/export \{[^}]*\bHelper\b/);
  });

  it('turns a require() of a builtin into an import on node', async () => {
    const code = await bundle([entry('node-cjs')], [createCommonJsPlugin([])], {
      platform: 'node',
    });

    expect(code).toMatch(/import \* as \w+ from "fs"/);
    expect(code).toMatch(/import \* as \w+ from "node:path"/);
    expect(code).not.toMatch(/__require\("(node:)?(fs|path)"\)/);
  });

  // esbuild doesn't know these builtins, unlike the ones above.
  it.each(['readline/promises', 'inspector/promises'])('imports the builtin %s', async name => {
    const requiring = path.join(ws, 'newer-builtin.js');
    fs.writeFileSync(requiring, `module.exports = require('${name}');\n`);

    const code = await bundle([requiring], [createCommonJsPlugin([])], { platform: 'node' });

    expect(code).toContain(`from "${name}"`);
  });

  // e.g. a polyfill for a builtin, which core lists as external for browser bundles.
  it.each(['browser', 'node'] as const)(
    'lets a later plugin redirect a required external on %s',
    async platform => {
      const redirect: esbuild.Plugin = {
        name: 'redirect',
        setup(build) {
          build.onResolve({ filter: /^readline\/promises$/ }, () => ({
            path: entry('fake-react'),
          }));
        },
      };
      const requiring = path.join(ws, 'redirected.js');
      fs.writeFileSync(requiring, `module.exports = require('readline/promises');\n`);
      const code = await bundle(
        [requiring],
        [createCommonJsPlugin(['readline/promises']), redirect],
        { platform }
      );

      expect(code).toContain('createElement');
      expect(code).not.toContain('from "readline/promises"');
    }
  );

  it('leaves requires alone when the output is not ESM', async () => {
    const code = await bundle([entry('fake-dom')], [createCommonJsPlugin(EXTERNAL)], {
      format: 'cjs',
    });

    expect(code).toContain('require("fake-react")');
  });
});

// Shared packages as core publishes them: a CJS one gets its module.exports as default plus a named
// export per key, unless it sets __esModule; then it only has the default.
const PUBLISHED = {
  mutated: `const main = () => main.state;
main.state = 'initial';
export default main;
const state = main.state;
export { state };
main.state = 'changed';`,
  umd: `class Delta {}
Delta.default = Delta;
Delta.Op = 'op';
export default Delta;
const Op = Delta.Op;
export { Op };`,
  // The browser build lacks a key that core saw in Node, like React's \`act\` in production.
  'fewer-keys': `const main = { a: 'a' };
export default main;
const a = main.a, act = main.act;
export { a, act };`,
  flagged: `const exports = { default: () => 'the default', named: 'the name' };
Object.defineProperty(exports, '__esModule', { value: true });
export default exports;`,
  primitive: `export default 'text';`,
  esm: `export default () => 'called';
export let count = 0;
export const increment = () => { count++; };`,
  // Methods live on the prototype, so they are no keys of the default.
  instance: `class Emitter { on() { return 'on'; } }
const emitter = new Emitter();
export default emitter;
export const on = emitter.on;`,
  'names-only': `export const a = 'a';`,
  'falsy-flag': `export default () => 'called';
export const __esModule = false, a = 'a';`,
  // The name Node uses for what a require() should return.
  'node-primitive': `export default 'text';
export { default as 'module.exports' } from './index.mjs';`,
};

// Externals that aren't shared, which Node loads itself on platform node. Their namespace has a
// `module.exports` key since Node 23.
const LOADED_BY_NODE = {
  'node-callable': `module.exports = () => 'called';
module.exports.state = 'state';`,
  'node-object': `module.exports = { v: 'v' };`,
  'node-flagged': `Object.defineProperty(exports, '__esModule', { value: true });
exports.default = () => 'the default';
exports.named = 'the name';`,
};

describe('require() of a shared package', () => {
  // What TypeScript and Babel emit for a default import.
  const INTEROP = 'const interop = m => (m && m.__esModule ? m : { default: m });';

  // Runs in its own process, as a browser would load it: Vitest has a global `require`.
  async function evaluate(source: string): Promise<unknown> {
    for (const [name, code] of Object.entries(PUBLISHED)) pkg(name, 'index.mjs', code);
    for (const [name, code] of Object.entries(LOADED_BY_NODE)) pkg(name, 'index.js', code);
    write('requires.js', `${INTEROP}\nmodule.exports = ${source};\n`);
    const external = Object.keys({ ...PUBLISHED, ...LOADED_BY_NODE });
    write(
      'requires.mjs',
      await bundle([path.join(ws, 'requires.js')], [createCommonJsPlugin(external)], { external })
    );
    write(
      'runner.mjs',
      `import result from './requires.mjs';\nconsole.log(JSON.stringify(result));\n`
    );
    const out = execFileSync(process.execPath, [path.join(ws, 'runner.mjs')], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return JSON.parse(out);
  }

  it.each([
    {
      name: 'a package that changes a property after loading',
      source: `require('mutated')()`,
      expected: 'changed',
    },
    {
      name: 'a UMD-like package that is its own default (#108)',
      source: `[typeof require('umd'), require('umd').Op, require('umd').default === require('umd')]`,
      expected: ['function', 'op', true],
    },
    {
      name: 'a package without a key core listed',
      source: `[Object.keys(require('fewer-keys')), '__esModule' in require('fewer-keys')]`,
      expected: [['a'], false],
    },
    {
      name: 'an __esModule package',
      source: `[interop(require('flagged')).default(), require('flagged').named]`,
      expected: ['the default', 'the name'],
    },
    {
      name: 'a function that Node loads itself',
      source: `[require('node-callable')(), require('node-callable').state]`,
      expected: ['called', 'state'],
    },
    {
      name: 'an object that Node loads itself',
      source: `require('node-object')`,
      expected: { v: 'v' },
    },
    {
      name: 'an __esModule package that Node loads itself',
      source: `[interop(require('node-flagged')).default(), require('node-flagged').named]`,
      expected: ['the default', 'the name'],
    },
    {
      name: 'a primitive that Node loads itself',
      source: `require('node-primitive')`,
      expected: 'text',
    },
  ])('gives the module.exports of $name', async ({ source, expected }) => {
    expect(await evaluate(source)).toEqual(expected);
  });

  // It looks the same as `module.exports = 'text'`, but only an ES module's callers use `.default`.
  it('keeps the `default` of a module that only has a primitive', async () => {
    expect(
      await evaluate(`[require('primitive').default, interop(require('primitive')).default]`)
    ).toEqual(['text', 'text']);
  });

  it('leaves an ES module that exports a falsy __esModule as is', async () => {
    const source = `(lib => [lib.__esModule, lib.default(), lib.a])(require('falsy-flag'))`;

    expect(await evaluate(source)).toEqual([false, 'called', 'a']);
  });

  it('gives compiled code the default of an ES module with other exports', async () => {
    expect(await evaluate(`interop(require('esm')).default()`)).toBe('called');
  });

  it('keeps the exports of an ES module live and enumerable', async () => {
    const source = `(lib => { lib.increment(); return [lib.count, Object.keys(lib).sort()]; })(require('esm'))`;

    expect(await evaluate(source)).toEqual([1, ['count', 'default', 'increment']]);
  });

  it('gives the default when the named exports are its inherited methods', async () => {
    expect(
      await evaluate(`Object.keys(require('instance')).concat(require('instance').on())`)
    ).toEqual(['on']);
  });

  // Like Node, which only sets __esModule when there is a default.
  it('leaves an ES module without a default unmarked', async () => {
    expect(await evaluate(`[interop(require('names-only')).default.a]`)).toEqual(['a']);
  });
});

describe('what counts as shared in a require()', () => {
  const convert = async (specifier: string, bareImports: string[], platform?: 'node') => {
    const requiring = path.join(ws, 'requires-name.js');
    fs.writeFileSync(requiring, `module.exports = require('${specifier}');\n`);
    const code = await bundle([requiring], [createCommonJsPlugin(bareImports)], {
      platform,
      external: [specifier, ...bareImports],
    });
    return /from "([^"]+)"/.exec(code)?.[1];
  };

  it.each([
    ['react', 'react'],
    ['@scope/pkg', '@scope/pkg'],
    ['rxjs/operators', 'rxjs/*'],
    ['react/jsx-runtime', 'react/jsx-runtime'],
  ])('converts %s with %s listed', async (specifier, listed) => {
    expect(await convert(specifier, [listed])).toBe(specifier);
  });

  // An unlisted subpath may be optional: as an import it would keep the whole file from loading.
  it.each([
    ['react/jsx-runtime', 'react'],
    ['react-dom', 'react'],
    ['rxjs', 'rxjs/*'],
  ])('leaves %s with only %s listed', async (specifier, listed) => {
    expect(await convert(specifier, [listed])).toBeUndefined();
  });

  // Else the build is green and only the browser tells.
  it('warns about an unlisted subpath of a listed name, and says how to fix it', async () => {
    const requiring = path.join(ws, 'requires-subpath.js');
    fs.writeFileSync(requiring, `module.exports = require('react/jsx-runtime');\n`);
    const { warnings } = await esbuild.build({
      entryPoints: [requiring],
      bundle: true,
      write: false,
      format: 'esm',
      logLevel: 'silent',
      plugins: [createCommonJsPlugin(['react'])],
    });

    expect(warnings.map(w => w.text)).toEqual([
      expect.stringContaining("add 'react/jsx-runtime' to 'externals'"),
    ]);
  });

  it('converts a name with a trailing slash without it', async () => {
    expect(await convert('buffer/', ['buffer'])).toBe('buffer');
    expect(await convert('buffer/', ['buffer'], 'node')).toBe('buffer');
  });

  // `buffer/` asks for the npm package, so it must not turn into Node's own.
  it('does not take a trailing slash for a builtin on node', async () => {
    expect(await convert('buffer/', [], 'node')).toBeUndefined();
  });
});
