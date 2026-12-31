import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import * as url from 'url';
import type { Plugin } from 'esbuild';
import { federationBuilder, type FederationInfo } from '@softarc/native-federation';
import { logger } from '@softarc/native-federation/internal';
import { typescriptAnalyzer } from '@softarc/native-federation-typescript-analyzer';
import { runEsBuildBuilder } from './builder.js';
import { createEsBuildAdapter } from './esbuild-adapter.js';

// "Testing an adapter" in core's docs/architecture/build-adapter.md: real builds through core from
// an empty cache, whose rebuilds must equal a fresh build and may not warn. Core 5.0.0 waits for it.
let root: string;

const abs = (file: string) => path.join(root, file);
const posix = (file: string) => file.split(path.sep).join('/');

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(abs(file)), { recursive: true });
  fs.writeFileSync(abs(file), contents);
}

function pkg(name: string, contents: string, type = 'commonjs', extra = {}): void {
  const manifest = { name, version: '1.0.0', type, main: 'index.js', ...extra };
  write(`node_modules/${name}/package.json`, JSON.stringify(manifest));
  write(`node_modules/${name}/index.js`, contents);
}

const SOURCES = {
  'libs/ui/index.ts': `export * from './button';\nexport * from './theme';\n`,
  'libs/ui/button.ts': `export const button = (s: string) => '[' + s + ']';\n`,
  'libs/ui/theme.ts': `export const theme = 'light';\n`,
  // Deep imports into the other library; only what its barrel exports may be rewritten.
  'libs/data/index.ts': [
    `import { theme } from '../ui/theme';`,
    `export const data = () => 'data:' + theme;`,
    '',
  ].join('\n'),
  'src/a.ts': [
    `import state from 'cjs-state';`,
    `import legacy from 'legacy';`,
    `import { greet } from 'esm-dep';`,
    `import { button } from '@org/ui';`,
    `import text from 'side:text';`,
    `import './a.css';`,
    `export const a = () => [button(greet('a')), state.name, legacy.name, text].join();`,
    '',
  ].join('\n'),
  'src/a.css': `@import 'esm-dep/style.css';\n.a { color: red; }\n`,
  'src/b.ts': [
    `import { data } from '@org/data';`,
    `import { common } from './common';`,
    `export const b = async () => data() + common + (await import('./lazy')).lazy;`,
    '',
  ].join('\n'),
  'src/common.ts': `export const common = ':common:';\n`,
  'src/lazy.ts': `import { common } from './common';\nexport const lazy = 'lazy' + common;\n`,
  'side.txt': 'side-text',
};

// Reads a file esbuild does not know about.
const sidePlugin: Plugin = {
  name: 'side',
  setup(build) {
    build.onResolve({ filter: /^side:text$/ }, () => ({ path: 'text', namespace: 'side' }));
    build.onLoad({ filter: /.*/, namespace: 'side' }, () => ({
      contents: fs.readFileSync(abs('side.txt'), 'utf8'),
      loader: 'text',
      // esbuild takes a relative path; core only absolute ones.
      watchFiles: ['side.txt'],
    }));
  },
};

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-contract-')));
  const dependencies = { 'cjs-state': '1.0.0', 'cjs-user': '1.0.0', 'esm-dep': '1.0.0' };
  write(
    'package.json',
    JSON.stringify({ name: 'app', version: '1.0.0', type: 'module', dependencies })
  );
  write('tsconfig.json', JSON.stringify({ extends: './tsconfig.base.json' }));
  write(
    'tsconfig.base.json',
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
        paths: {
          '@org/ui': ['./libs/ui/index.ts'],
          '@org/data': ['./libs/data/index.ts'],
          '@org/kit': ['./built/kit'],
        },
      },
    })
  );
  write(
    'federation.config.mjs',
    `import { fromPackageJson, fromTsConfig, withNativeFederation } from '@softarc/native-federation/config';
export default withNativeFederation({
  name: 'app',
  exposes: { './a': './src/a.ts', './b': './src/b.ts' },
  shared: fromPackageJson('package.json'),
  sharedMappings: fromTsConfig('tsconfig.json'),
});
`
  );
  // A built library, as ng-packagr writes it: the entry file is not in the folder the path names.
  write(
    'built/kit/package.json',
    JSON.stringify({
      name: '@org/kit',
      version: '1.0.0',
      type: 'module',
      module: 'fesm2022/kit.mjs',
      typings: 'index.d.ts',
      exports: { '.': { types: './index.d.ts', default: './fesm2022/kit.mjs' } },
    })
  );
  write('built/kit/index.d.ts', `export declare const count: () => number;\n`);
  write('built/kit/fesm2022/kit.mjs', `let n = 0;\nexport const count = () => ++n;\n`);
  pkg(
    'esm-dep',
    `import user from 'cjs-user';\nexport const greet = s => user.hello + s;\n`,
    'module',
    {
      exports: { '.': './index.js', './style.css': './style.css' },
    }
  );
  write('node_modules/esm-dep/style.css', `.dep { color: blue; }\n`);
  pkg('cjs-state', `exports.name = 'state';\n`);
  // A trailing slash asks for the installed package, not a builtin.
  pkg('cjs-user', `exports.hello = require('cjs-state/').name + ':';\n`);
  // Not shared, so it is inlined into the exposed module.
  pkg('legacy', `exports.name = 'legacy-' + require('cjs-state').name;\n`);

  const core = createRequire(import.meta.url).resolve('@softarc/native-federation/package.json');
  fs.mkdirSync(abs('node_modules/@softarc'), { recursive: true });
  fs.symlinkSync(path.dirname(core), abs('node_modules/@softarc/native-federation'), 'junction');
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let warnings: string[];

beforeEach(() => {
  for (const [file, contents] of Object.entries(SOURCES)) write(file, contents);
  warnings = [];
  vi.spyOn(logger, 'warn').mockImplementation(message => void warnings.push(String(message)));
});

afterEach(() => vi.restoreAllMocks());

let run = 0;

async function open({ dev = true } = {}) {
  const outputPath = `dist/${++run}`;
  const tsConfig = abs('tsconfig.json');
  const adapter = createEsBuildAdapter(
    { plugins: [sidePlugin] },
    { workspaceRoot: root, dev, tsConfig }
  );
  const build = vi.spyOn(adapter, 'build');
  const fb = await federationBuilder.init({
    options: {
      workspaceRoot: root,
      outputPath,
      federationConfig: 'federation.config.mjs',
      dev,
      cacheRoot: `cache/${run}`,
      analyzer: typescriptAnalyzer({ tsConfig }),
    },
    adapter,
  });
  return { fb, build, outputPath };
}

// esbuild's comments name the cache folder, which differs per run.
const read = (outputPath: string, file: string) =>
  fs.readFileSync(abs(path.join(outputPath, file)), 'utf8').replaceAll(/cache\/\d+\//g, 'cache/');

// remoteEntry.json and the bytes of every file it leads to. Stale files of earlier rebuilds may
// stay behind, so the folder itself is not compared.
function published(outputPath: string): Record<string, string> {
  const files: Record<string, string> = {
    'remoteEntry.json': read(outputPath, 'remoteEntry.json'),
  };
  const present = new Set(fs.readdirSync(abs(outputPath)));
  const queue = Object.values(files);
  while (queue.length) {
    for (const [file] of queue.pop()!.matchAll(/[\w@.~-]+\.(?:js|css)\b/g)) {
      if (files[file] !== undefined || !present.has(file)) continue;
      queue.push((files[file] = read(outputPath, file)));
    }
  }
  return files;
}

async function fresh(): Promise<Record<string, string>> {
  const { fb, outputPath } = await open();
  await fb.build();
  await fb.close();
  return published(outputPath);
}

// Loads the exposed modules in Node with the build's own names, as an import map would.
function execute(info: FederationInfo, outputPath: string): string {
  const { imports } = JSON.parse(read(outputPath, 'importmap.json')) as {
    imports: Record<string, string>;
  };
  const names = Object.fromEntries(
    Object.entries(imports).map(([name, file]) => [
      name,
      url.pathToFileURL(abs(path.join(outputPath, file))).href,
    ])
  );
  const file = (key: string) =>
    url.pathToFileURL(
      abs(path.join(outputPath, info.exposes.find(e => e.key === key)!.outFileName))
    ).href;
  write(`${outputPath}/package.json`, '{"type":"module"}');
  write(
    `${outputPath}/run.mjs`,
    `import { registerHooks } from 'node:module';
const names = ${JSON.stringify(names)};
registerHooks({ resolve: (s, c, next) => (names[s] ? { url: names[s], shortCircuit: true } : next(s, c)) });
const { a } = await import(${JSON.stringify(file('./a'))});
const { b } = await import(${JSON.stringify(file('./b'))});
console.log(a() + '|' + (await b()));
`
  );
  return execFileSync(process.execPath, [abs(`${outputPath}/run.mjs`)], {
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

describe('the adapter contract, through core', () => {
  it.each([true, false])('builds output that runs (dev=%s)', async dev => {
    const { fb, outputPath } = await open({ dev });
    await fb.build();
    await fb.close();

    expect(fb.federationInfo.shared.map(s => s.packageName).sort()).toEqual([
      '@org/data',
      '@org/ui',
      'cjs-state',
      'cjs-user',
      'esm-dep',
    ]);
    expect(execute(fb.federationInfo, outputPath)).toBe(
      '[state:a],state,legacy-state,side-text|data:light:common:lazy:common:'
    );
    expect(warnings).toEqual([]);
  });

  // Core publishes the library under its name either way; a copy in the importer would be a second
  // instance of it.
  it('shares one instance of a built library that is imported by its folder', async () => {
    write('src/a.ts', `import { count } from '@org/kit';\nexport const a = () => 'a' + count();\n`);
    write(
      'src/b.ts',
      `import { count } from '../built/kit';\nexport const b = async () => 'b' + count();\n`
    );
    const { fb, outputPath } = await open();
    await fb.build();
    await fb.close();

    expect(fb.federationInfo.shared.map(s => s.packageName)).toContain('@org/kit');
    expect(execute(fb.federationInfo, outputPath)).toBe('a1|b2');
    expect(warnings).toEqual([]);
  });

  it('bundles a stylesheet of a shared package, which no import map can resolve', async () => {
    const { fb, outputPath } = await open();
    await fb.build();
    await fb.close();

    const css = fs.readdirSync(abs(outputPath)).filter(f => f.endsWith('.css'));
    const text = css.map(f => read(outputPath, f)).join('\n');
    expect(text).toContain('.dep');
    expect(text).not.toContain('@import');
  });

  it.each([
    ['an exposed module', 'src/common.ts', `export const common = ':edited:';\n`],
    ['a file of a mapping', 'libs/ui/button.ts', `export const button = (s: string) => s;\n`],
    // `theme` no longer comes from the barrel, so the deep import must turn into a copy.
    ['a barrel that drops a name', 'libs/ui/index.ts', `export * from './button';\n`],
    ['a file only a plugin reads', 'side.txt', 'edited-text'],
  ])('rebuilds %s to what a fresh build gives', async (name, file, contents) => {
    const { fb, build, outputPath } = await open();
    await fb.build();
    expect([...fb.inputs].map(posix)).toContain(posix(abs(file)));

    build.mockClear();
    write(file, contents);
    await fb.build({ modifiedFiles: [posix(abs(file))] });
    expect(build).toHaveBeenCalled();
    // Something is left alone: a rebuild is not a full build.
    expect(build.mock.calls.length).toBeLessThan(6);
    expect([...fb.inputs].map(posix)).toContain(posix(abs(file)));
    await fb.close();

    const rebuilt = [...warnings];
    expect(published(outputPath)).toEqual(await fresh());
    expect(rebuilt).toEqual(
      name.startsWith('a barrel') ? [expect.stringContaining('does not re-export theme')] : []
    );
  });

  it('reports the tsconfig and what it extends as inputs', async () => {
    const { fb } = await open();
    await fb.build();
    await fb.close();

    expect([...fb.inputs].map(posix)).toEqual(
      expect.arrayContaining([posix(abs('tsconfig.json')), posix(abs('tsconfig.base.json'))])
    );
  });

  it('names the stylesheet of an exposed module by its content in production', async () => {
    const names = async (css: string) => {
      write('src/a.css', css);
      const { fb, outputPath } = await open({ dev: false });
      await fb.build();
      await fb.close();
      return fs.readdirSync(abs(outputPath)).filter(file => file.endsWith('.css'));
    };

    const [first, ...others] = await names('.a { color: red; }');
    expect(others).toEqual([]);
    expect(first).toMatch(/-[0-9a-f]{8}\.css$/);
    expect(await names('.a { color: blue; }')).not.toEqual([first]);
  });

  it('recovers from a syntax error', async () => {
    const { fb, outputPath } = await open();
    await fb.build();

    const modifiedFiles = [posix(abs('src/common.ts'))];
    write('src/common.ts', `export const common = ;\n`);
    await expect(fb.build({ modifiedFiles })).rejects.toThrow();
    write('src/common.ts', `export const common = ':fixed:';\n`);
    await fb.build({ modifiedFiles });
    await fb.close();

    expect(published(outputPath)).toEqual(await fresh());
  });
});

// With core's own file watcher; builder.spec.ts replaces it.
describe('watch mode on real files', () => {
  async function watch(plugins: Plugin[]) {
    const outputPath = `dist/${++run}`;
    const builder = await runEsBuildBuilder('federation.config.mjs', {
      workspaceRoot: root,
      outputPath,
      cachePath: `cache/${run}`,
      dev: true,
      watch: true,
      rebuildDelay: 20,
      adapterConfig: { plugins },
    });
    const output = () => Object.values(published(outputPath)).join('\n');
    return { builder, output };
  }

  it('picks up a file only a plugin reads', async () => {
    const { builder, output } = await watch([sidePlugin]);
    try {
      write('side.txt', 'watched-text');
      await vi.waitFor(() => expect(output()).toContain('watched-text'), { timeout: 5000 });
    } finally {
      await builder.close();
    }
  });

  it.each([
    { name: 'a mapping', file: 'libs/ui/theme.ts', variable: 'theme' },
    { name: 'an exposed module', file: 'src/common.ts', variable: 'common' },
  ])('does not lose a save in $name during the first build', async ({ file, variable }) => {
    let saved = false;
    const saveOnce: Plugin = {
      name: 'save-once',
      setup: build =>
        build.onEnd(({ metafile }) => {
          // Once a bundle has read the old contents.
          if (saved || !metafile!.inputs[file]) return;
          saved = true;
          write(file, `export const ${variable} = 'saved-early';\n`);
        }),
    };
    const { builder, output } = await watch([sidePlugin, saveOnce]);
    try {
      await vi.waitFor(() => expect(output()).toContain('saved-early'), { timeout: 5000 });
    } finally {
      await builder.close();
    }
  });

  it.each(['late', 'new-folder/late'])(
    'picks up src/%s.ts created after its import',
    async name => {
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const { builder, output } = await watch([sidePlugin]);
      try {
        write('src/common.ts', `export { late as common } from './${name}';\n`);
        await vi.waitFor(() => expect(error).toHaveBeenCalled(), { timeout: 5000 });
        write(`src/${name}.ts`, `export const late = 'created-late';\n`);
        await vi.waitFor(() => expect(output()).toContain('created-late'), { timeout: 5000 });
      } finally {
        await builder.close();
        fs.rmSync(abs(`src/${name}.ts`), { force: true });
      }
    }
  );

  it('does not watch the node_modules next to an exposed file, but still the file', async () => {
    write('apps/mfe/main.ts', `export const main = 'before';\n`);
    write('apps/mfe/node_modules/dep/index.js', '');
    write(
      'apps/mfe/federation.config.mjs',
      `import { withNativeFederation } from '@softarc/native-federation/config';
export default withNativeFederation({ name: 'mfe', exposes: { './main': './apps/mfe/main.ts' } });
`
    );
    const dirs: string[] = [];
    const outputPath = `dist/${++run}`;
    const builder = await runEsBuildBuilder('apps/mfe/federation.config.mjs', {
      workspaceRoot: root,
      outputPath,
      cachePath: `cache/${run}`,
      dev: true,
      watch: true,
      rebuildDelay: 20,
      watcher: (dir, options, onEvent) => {
        if (options.recursive) dirs.push(posix(dir));
        const handle = fs.watch(dir, options);
        handle.on('change', (...[, file]) => onEvent(file === null ? null : String(file)));
        return { close: () => handle.close() };
      },
    });
    try {
      expect(dirs).not.toContain(posix(abs('apps/mfe')));
      write('apps/mfe/main.ts', `export const main = 'after';\n`);
      await vi.waitFor(
        () => expect(Object.values(published(outputPath)).join()).toContain('after'),
        { timeout: 5000 }
      );
    } finally {
      await builder.close();
    }
  });
});
