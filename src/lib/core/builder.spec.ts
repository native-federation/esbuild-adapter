import type { PluginBuild } from 'esbuild';
import type { Mock } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import type { FederationInfo } from '@softarc/native-federation';
import type { NFBundleOutput } from '@softarc/native-federation/domain';
import type * as BuilderModule from './builder.js';
import type { EsBuildAdapterConfig } from '../domain/adapter-config.contract.js';
import type * as CoreModule from '@softarc/native-federation';
import type * as InternalModule from '@softarc/native-federation/internal';
import type * as WriteResultModule from '../utils/write-result.js';
import {
  AbortedError,
  logger,
  type NfFileWatcher,
  type NfFileWatcherOptions,
} from '@softarc/native-federation/internal';

// Watch mode gets a fake watcher so the specs can fire changes and inspect what is watched;
// createNfWatcher is only called with watch on, so one-shot builds are unaffected.
const fakeWatcher = vi.hoisted(() => ({
  options: undefined as NfFileWatcherOptions | undefined,
  added: [] as { paths: string[]; poll: boolean }[],
  closes: 0,
  clears: 0,
}));

vi.mock('@softarc/native-federation/internal', async importOriginal => ({
  ...(await importOriginal<typeof InternalModule>()),
  createNfWatcher: (options: NfFileWatcherOptions): NfFileWatcher => {
    fakeWatcher.options = options;
    return {
      addPaths: (paths, opts) =>
        fakeWatcher.added.push({ paths: [paths].flat(), poll: !!opts?.poll }),
      close: async () => {
        fakeWatcher.closes++;
      },
      get: () => new Set(),
      clear: () => void fakeWatcher.clears++,
      mutate: () => undefined,
    };
  },
}));

// Records what the adapter hands core.
const adapterResults = vi.hoisted(() => [] as NFBundleOutput[]);

vi.mock('../utils/write-result.js', async importOriginal => {
  const actual = await importOriginal<typeof WriteResultModule>();
  return {
    writeResult: (...args: Parameters<typeof actual.writeResult>) => {
      const results = actual.writeResult(...args);
      adapterResults.push(...results);
      return results;
    },
  };
});

type Build = CoreModule.FederationBuilder['build'];

// Stands in for `fb.build` on rebuilds only; core's own runs unless a spec overrides it.
const rebuilds = vi.hoisted(() => ({ spy: undefined as unknown as Mock<Build> }));

vi.mock('@softarc/native-federation', async importOriginal => {
  const actual = await importOriginal<typeof CoreModule>();
  return {
    ...actual,
    federationBuilder: {
      init: async (params: Parameters<typeof actual.federationBuilder.init>[0]) => {
        const fb = await actual.federationBuilder.init(params);
        const { build } = fb;
        rebuilds.spy = vi.fn(build);
        fb.build = opts => (opts?.modifiedFiles ? rebuilds.spy(opts) : build(opts));
        return fb;
      },
    },
  };
});

// Minimal workspace: one shared npm package, one exposed module and one tsconfig path mapping.
function createFixture(root: string): void {
  const write = (file: string, content: string) => {
    const full = path.join(root, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  write(
    'package.json',
    JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      dependencies: { 'tiny-dep': '1.2.3', 'modern-dep': '2.0.0', 'linked-dep': '1.0.0' },
    })
  );
  write(
    'tsconfig.json',
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
        paths: {
          '@fixture/ui': ['./libs/ui/index.ts'],
          '@fixture/kit': ['./libs/kit/index.ts'],
          '@fixture/env': ['./env.ts'],
        },
      },
    })
  );
  write(
    'node_modules/tiny-dep/package.json',
    JSON.stringify({ name: 'tiny-dep', version: '1.2.3', type: 'module', exports: './index.js' })
  );
  write('node_modules/tiny-dep/index.js', `export const greet = name => 'hello ' + name;\n`);
  write('src/tiny-dep-shim.js', `export const greet = name => '<SHIM> ' + name;\n`);
  write(
    'libs/ui/index.ts',
    `export const button = (label: string) => '[' + label + ']<ROOT_UI>';\n`
  );
  write(
    'src/component.ts',
    [
      `import { greet } from 'tiny-dep';`,
      `import { button } from '@fixture/ui';`,
      `export const render = () => button(greet('world'));`,
      '',
    ].join('\n')
  );
  write(
    'federation.config.mjs',
    [
      `import { withNativeFederation, fromPackageJson, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'fixture',`,
      `  exposes: { './component': './src/component.ts' },`,
      `  shared: fromPackageJson('package.json').only(['tiny-dep']),`,
      `  sharedMappings: fromTsConfig('tsconfig.json').only(['@fixture/ui']).patch(['@fixture/ui'], { version: '1.0.0' }),`,
      `});`,
      '',
    ].join('\n')
  );

  // Two exposes importing the same module, so esbuild has something to split out.
  write('src/common.ts', `export const shout = (s: string) => s.toUpperCase() + '!!!';\n`);
  write('src/a.ts', `import { shout } from './common';\nexport const a = () => shout('a');\n`);
  write('src/b.ts', `import { shout } from './common';\nexport const b = () => shout('b');\n`);
  write(
    'federation.chunks.config.mjs',
    [
      `import { withNativeFederation } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'chunked',`,
      `  exposes: { './a': './src/a.ts', './b': './src/b.ts' },`,
      `});`,
      '',
    ].join('\n')
  );

  // An expose that reaches the shared chunk statically and a lazy module through a literal
  // import(), which esbuild splits into a file of its own.
  write(
    'src/lazy.ts',
    `import { shout } from './common';\nexport const lazy = () => shout('lazy');\n`
  );
  write(
    'src/eager.ts',
    [
      `import { shout } from './common';`,
      `export const eager = () => import('./lazy').then(m => m.lazy() + shout('eager'));`,
      '',
    ].join('\n')
  );
  write(
    'federation.lazy.config.mjs',
    [
      `import { withNativeFederation, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'lazy',`,
      `  exposes: { './a': './src/a.ts', './eager': './src/eager.ts' },`,
      `});`,
      '',
    ].join('\n')
  );

  // An expose named like the chunk esbuild splits out of it, with content names its
  // output and that chunk both come out as chunk-<hash>.js.
  write(
    'src/chunk.ts',
    `import { shout } from './common';\nexport const chunk = () => shout('<CHUNK_ENTRY>');\n`
  );
  write(
    'federation.chunk-name.config.mjs',
    [
      `import { withNativeFederation, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'chunk-name',`,
      `  exposes: { './chunk': './src/chunk.ts', './a': './src/a.ts' },`,
      `});`,
      '',
    ].join('\n')
  );

  // An expose reaching into a mapped lib by relative path, both through a file the barrel
  // re-exports and through one it keeps private.
  write('libs/kit/index.ts', `export * from './button';\n`);
  write('libs/kit/button.ts', `export const kitButton = (s: string) => s + '<KIT_BUTTON>';\n`);
  write('libs/kit/internal.ts', `export const secret = () => '<KIT_INTERNAL>';\n`);
  write(
    'src/deep.ts',
    [
      `import { kitButton } from '@fixture/kit';`,
      `import { kitButton as deepButton } from '../libs/kit/button';`,
      `import { secret } from '../libs/kit/internal';`,
      `export const render = () => kitButton('a') + deepButton('b') + secret();`,
      '',
    ].join('\n')
  );
  write(
    'federation.mappings.config.mjs',
    [
      `import { withNativeFederation, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'mappings',`,
      `  exposes: { './deep': './src/deep.ts' },`,
      `  sharedMappings: fromTsConfig('tsconfig.json').only(['@fixture/kit']).patch(['@fixture/kit'], { version: '1.0.0' }),`,
      `});`,
      '',
    ].join('\n')
  );

  // An expose reading a user define and using syntax a lower target has to transpile away.
  write(
    'src/defined.ts',
    [
      `export { pick } from 'modern-dep';`,
      `declare const BUILD_ID: string;`,
      `export const info = (o?: { id?: string }) => (o?.id ?? BUILD_ID) + '<DEFINED>';`,
      '',
    ].join('\n')
  );
  // A shared npm package the expose above imports: gets target and sourcemap, but not define
  // (native-federation-core#152). Unimported shared packages are dropped from the build.
  write(
    'node_modules/modern-dep/package.json',
    JSON.stringify({ name: 'modern-dep', version: '2.0.0', type: 'module', exports: './index.js' })
  );
  write(
    'node_modules/modern-dep/index.js',
    `export const pick = o => (o?.id ?? BUILD_ID) + '<MODERN>';\n`
  );
  write(
    'federation.passthrough.config.mjs',
    [
      `import { withNativeFederation, fromPackageJson, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'passthrough',`,
      `  exposes: { './defined': './src/defined.ts' },`,
      `  shared: fromPackageJson('package.json').only(['modern-dep']),`,
      `});`,
      '',
    ].join('\n')
  );

  // A shared package that is npm-linked: node_modules holds a symlink to a checkout outside it.
  write(
    'checkouts/linked-dep/package.json',
    JSON.stringify({ name: 'linked-dep', version: '1.0.0', type: 'module', exports: './index.js' })
  );
  write('checkouts/linked-dep/index.js', `export const linked = () => '<LINKED>';\n`);
  fs.symlinkSync(
    path.join(root, 'checkouts/linked-dep'),
    path.join(root, 'node_modules/linked-dep'),
    'junction'
  );
  write(
    'src/watched.ts',
    [
      `import { linked } from 'linked-dep';`,
      `import { button } from '@fixture/ui';`,
      `export const render = () => button(linked());`,
      '',
    ].join('\n')
  );
  write(
    'federation.watch.config.mjs',
    [
      `import { withNativeFederation, fromPackageJson, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'watched',`,
      `  exposes: { './watched': './src/watched.ts' },`,
      `  shared: fromPackageJson('package.json').only(['linked-dep']),`,
      `  sharedMappings: fromTsConfig('tsconfig.json').only(['@fixture/ui']).patch(['@fixture/ui'], { version: '1.0.0' }),`,
      `});`,
      '',
    ].join('\n')
  );

  // A mapping whose entry sits in the workspace root, so its dirname is the root itself.
  write('env.ts', `export const env = '<ENV>';\n`);
  write('src/uses-env.ts', `import { env } from '@fixture/env';\nexport const read = () => env;\n`);
  write(
    'federation.watch-root.config.mjs',
    [
      `import { withNativeFederation, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'watch-root',`,
      `  exposes: { './uses-env': './src/uses-env.ts' },`,
      `  sharedMappings: fromTsConfig('tsconfig.json').only(['@fixture/env']).patch(['@fixture/env'], { version: '1.0.0' }),`,
      `});`,
      '',
    ].join('\n')
  );

  // A monorepo app built with its own folder as workspaceRoot while cwd stays at the repo root.
  // It has no tsconfig of its own: core reads the mappings from the root one it finds from cwd.
  write(
    'apps/remote/package.json',
    JSON.stringify({ name: 'remote', version: '1.0.0', dependencies: { 'tiny-dep': '1.2.3' } })
  );
  write(
    'apps/remote/src/component.ts',
    [
      `import { greet } from 'tiny-dep';`,
      `import { button } from '@fixture/ui';`,
      `export const render = () => button(greet('remote'));`,
      '',
    ].join('\n')
  );
  write(
    'apps/remote/federation.config.mjs',
    [
      `import { withNativeFederation, fromPackageJson, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'remote',`,
      `  exposes: { './component': './src/component.ts' },`,
      `  shared: fromPackageJson('package.json').only(['tiny-dep']),`,
      `  sharedMappings: fromTsConfig('../../tsconfig.json').only(['@fixture/ui']).patch(['@fixture/ui'], { version: '1.0.0' }),`,
      `});`,
      '',
    ].join('\n')
  );

  // An app whose tsconfig.json and tsconfig.base.json map '@fixture/ui' to different libs. Core's
  // own lookup prefers tsconfig.base.json (and from cwd it would find the repo root's tsconfig), so
  // only the builder's tsconfig.json default lands on <TSCONFIG_JSON>.
  write(
    'apps/tsdefault/package.json',
    JSON.stringify({ name: 'tsdefault', version: '1.0.0', dependencies: {} })
  );
  for (const [file, lib] of [
    ['tsconfig.json', 'from-json'],
    ['tsconfig.base.json', 'from-base'],
  ] as const) {
    write(
      `apps/tsdefault/${file}`,
      JSON.stringify({ compilerOptions: { paths: { '@fixture/ui': [`./libs/${lib}/index.ts`] } } })
    );
  }
  write('apps/tsdefault/libs/from-json/index.ts', `export const ui = () => '<TSCONFIG_JSON>';\n`);
  write('apps/tsdefault/libs/from-base/index.ts', `export const ui = () => '<TSCONFIG_BASE>';\n`);
  write(
    'apps/tsdefault/src/component.ts',
    `import { ui } from '@fixture/ui';\nexport const render = () => ui();\n`
  );
  write(
    'apps/tsdefault/federation.config.mjs',
    [
      `import { withNativeFederation, fromTsConfig } from '@softarc/native-federation/config';`,
      `export default withNativeFederation({`,
      `  name: 'tsdefault',`,
      `  exposes: { './component': './src/component.ts' },`,
      `  sharedMappings: fromTsConfig('tsconfig.json').only(['@fixture/ui']).patch(['@fixture/ui'], { version: '1.0.0' }),`,
      `});`,
      '',
    ].join('\n')
  );

  // federation.config.mjs imports core; link the adapter's copy so it resolves from the tmp dir.
  const require = createRequire(import.meta.url);
  const corePkg = path.dirname(require.resolve('@softarc/native-federation/package.json'));
  fs.mkdirSync(path.join(root, 'node_modules/@softarc'), { recursive: true });
  fs.symlinkSync(corePkg, path.join(root, 'node_modules/@softarc/native-federation'), 'junction');
}

describe('runEsBuildBuilder', () => {
  let root: string;
  let originalCwd: string;

  let runEsBuildBuilder: typeof BuilderModule.runEsBuildBuilder;

  beforeAll(async () => {
    originalCwd = process.cwd();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-')));
    createFixture(root);
    // esbuild pins cwd as its working dir when first loaded, so chdir before importing the builder
    // (vitest isolates modules per spec file). Core reads the builder's tsConfig and only falls back
    // to the tsconfig next to cwd's package.json when there is none (the apps/remote case below).
    process.chdir(root);
    ({ runEsBuildBuilder } = await import('./builder.js'));
  });

  afterAll(() => {
    process.chdir(originalCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('builds shared deps, shared mappings and exposed modules into remoteEntry.json', async () => {
    const builder = await runEsBuildBuilder('federation.config.mjs', {
      workspaceRoot: root,
      outputPath: 'dist',
      cachePath: 'node_modules/.cache/nf',
      tsConfig: 'tsconfig.json',
      adapterConfig: { plugins: [], frameworks: [] },
    });
    await builder.close();

    const outDir = path.join(root, 'dist');
    const remoteEntry = JSON.parse(
      fs.readFileSync(path.join(outDir, 'remoteEntry.json'), 'utf-8')
    ) as FederationInfo;
    const { shared } = remoteEntry;

    expect(remoteEntry.name).toBe('fixture');

    const tinyDep = shared.find(s => s.packageName === 'tiny-dep');
    expect(tinyDep).toMatchObject({ singleton: true, strictVersion: true, version: '1.2.3' });
    expect(fs.existsSync(path.join(outDir, tinyDep!.entries['tiny-dep']!))).toBe(true);

    const ui = shared.find(s => s.packageName === '@fixture/ui');
    expect(ui).toBeDefined();
    expect(fs.readFileSync(path.join(outDir, ui!.entries['@fixture/ui']!), 'utf-8')).toContain('[');

    expect(remoteEntry.exposes).toHaveLength(1);
    const [exposed] = remoteEntry.exposes;
    expect(exposed!.key).toBe('./component');

    // Shared deps and mappings must stay external to the exposed bundle.
    const exposedCode = fs.readFileSync(path.join(outDir, exposed!.outFileName), 'utf-8');
    expect(exposedCode).toMatch(/from\s*["']tiny-dep["']/);
    expect(exposedCode).toMatch(/from\s*["']@fixture\/ui["']/);
    expect(exposedCode).not.toContain('hello ');
  });

  const build = async (
    federationConfig: string,
    outputPath: string,
    adapterConfig: Partial<EsBuildAdapterConfig> = {}
  ) => {
    const builder = await runEsBuildBuilder(federationConfig, {
      workspaceRoot: root,
      outputPath,
      cachePath: `node_modules/.cache/${outputPath}`,
      tsConfig: 'tsconfig.json',
      adapterConfig: { plugins: [], frameworks: [], ...adapterConfig },
    });
    await builder.close();
    const outDir = path.join(root, outputPath);
    const remoteEntry = JSON.parse(
      fs.readFileSync(path.join(outDir, 'remoteEntry.json'), 'utf-8')
    ) as FederationInfo;
    const jsFiles = fs.readdirSync(outDir).filter(f => f.endsWith('.js'));
    return { outDir, remoteEntry, jsFiles };
  };

  it('splits shared code into a chunk that every expose imports', async () => {
    const { outDir, remoteEntry, jsFiles } = await build(
      'federation.chunks.config.mjs',
      'dist-chunks'
    );

    const exposed = remoteEntry.exposes.map(e => e.outFileName);
    const chunks = jsFiles.filter(f => !exposed.includes(f));
    expect(chunks).toHaveLength(1);
    expect(fs.readFileSync(path.join(outDir, chunks[0]!), 'utf-8')).toContain('!!!');

    expect(remoteEntry.chunks!['exposed']!.exposes).toEqual({ './a': chunks, './b': chunks });
    for (const file of exposed) {
      const code = fs.readFileSync(path.join(outDir, file), 'utf-8');
      expect(code).not.toContain('!!!');
      expect(code).toContain(`./${chunks[0]}`);
    }
  });

  // Core reads the imports of the files the adapter reports as chunks; one reported as an asset
  // would be missing here, and one reported as an entry fails the build.
  it('maps each expose to the chunks to preload, without the lazy ones', async () => {
    const { outDir, remoteEntry, jsFiles } = await build('federation.lazy.config.mjs', 'dist-lazy');

    const containing = (text: string) =>
      jsFiles.filter(f => fs.readFileSync(path.join(outDir, f), 'utf-8').includes(text));
    const shared = containing('!!!');
    expect(shared).toHaveLength(1);
    // The lazy module is a file of its own next to the two exposes and the shared chunk.
    expect(jsFiles).toHaveLength(4);
    expect(remoteEntry.chunks!['exposed']!.exposes).toEqual({ './a': shared, './eager': shared });
  });

  // core#193: core once published the split chunk as `./chunk`.
  it('maps an expose named "chunk" to its own entry, not to a split chunk', async () => {
    const { outDir, remoteEntry } = await build(
      'federation.chunk-name.config.mjs',
      'dist-chunk-name'
    );

    const codeOf = (key: string) =>
      fs.readFileSync(
        path.join(outDir, remoteEntry.exposes.find(e => e.key === key)!.outFileName),
        'utf-8'
      );
    expect(codeOf('./chunk')).toContain('<CHUNK_ENTRY>');
    expect(codeOf('./a')).toMatch(/\(["']a["']\)/);
  });

  // esbuild reports the replacement file as the entry point, so the adapter must match against it.
  it('names the entry of a shared package built from a replacement file', async () => {
    adapterResults.length = 0;
    const { outDir, remoteEntry } = await build('federation.config.mjs', 'dist-replaced', {
      fileReplacements: { 'node_modules/tiny-dep/index.js': 'src/tiny-dep-shim.js' },
    });

    const tinyDep = remoteEntry.shared.find(s => s.packageName === 'tiny-dep')!;
    expect(fs.readFileSync(path.join(outDir, tinyDep.entries['tiny-dep']!), 'utf-8')).toContain(
      '<SHIM>'
    );
    // Core renames the file afterwards, so look the result up by what it was built for.
    expect(adapterResults).toContainEqual(
      expect.objectContaining({ kind: 'entry', entry: expect.stringContaining('tiny_dep') })
    );
  });

  it('rewrites a relative import into a shared mapping to the mapping specifier', async () => {
    const { outDir, remoteEntry } = await build('federation.mappings.config.mjs', 'dist-mappings');

    const kit = remoteEntry.shared.find(s => s.packageName === '@fixture/kit');
    expect(fs.readFileSync(path.join(outDir, kit!.entries['@fixture/kit']!), 'utf-8')).toContain(
      '<KIT_BUTTON>'
    );

    const [exposed] = remoteEntry.exposes;
    const code = fs.readFileSync(path.join(outDir, exposed!.outFileName), 'utf-8');
    expect(code).not.toContain('<KIT_BUTTON>');
    expect(code).toMatch(/from\s*["']@fixture\/kit["']/);
    expect(code).not.toContain('libs/kit');
    // The barrel doesn't publish internal.ts, so rewriting would import a name that isn't there.
    expect(code).toContain('<KIT_INTERNAL>');
  });

  it('passes define, target and sourcemap through to the exposes build', async () => {
    const { outDir, remoteEntry } = await build('federation.passthrough.config.mjs', 'dist-pass', {
      define: { BUILD_ID: '"build-42"' },
      target: 'es2019',
      sourcemap: true,
    });

    const [exposed] = remoteEntry.exposes;
    const code = fs.readFileSync(path.join(outDir, exposed!.outFileName), 'utf-8');
    expect(code).toContain('build-42');
    expect(code).not.toContain('BUILD_ID');
    // es2019 predates optional chaining and nullish coalescing.
    expect(code).not.toContain('?.');
    expect(code).not.toContain('??');
    // A prod build has no source maps unless asked for.
    expect(fs.existsSync(path.join(outDir, exposed!.outFileName + '.map'))).toBe(true);
  });

  it('passes target and sourcemap, but not define, through to shared npm packages', async () => {
    const { outDir, remoteEntry } = await build(
      'federation.passthrough.config.mjs',
      'dist-pass-shared',
      {
        define: { BUILD_ID: '"build-42"' },
        target: 'es2019',
        sourcemap: true,
      }
    );

    const modernDep = remoteEntry.shared.find(s => s.packageName === 'modern-dep');
    const code = fs.readFileSync(path.join(outDir, modernDep!.entries['modern-dep']!), 'utf-8');
    expect(code).toContain('<MODERN>');
    expect(code).not.toContain('?.');
    expect(code).not.toContain('??');
    // The externals cache key can't see define, so it must not leak into the shared bundle.
    expect(code).toContain('BUILD_ID');
    expect(code).not.toContain('build-42');
    // Core hashes the entry's name after bundling but leaves its map under the pre-hash name, so
    // follow the link rather than assuming `<outFileName>.map`.
    const mapFile = /\/\/# sourceMappingURL=(\S+)/.exec(code)?.[1];
    expect(mapFile).toBeDefined();
    expect(fs.existsSync(path.join(outDir, mapFile!))).toBe(true);
  });

  it('keeps the defaults when no passthroughs are set', async () => {
    const { outDir, remoteEntry } = await build(
      'federation.passthrough.config.mjs',
      'dist-pass-defaults'
    );

    const [exposed] = remoteEntry.exposes;
    const code = fs.readFileSync(path.join(outDir, exposed!.outFileName), 'utf-8');
    expect(code).toContain('??');
    expect(fs.existsSync(path.join(outDir, exposed!.outFileName + '.map'))).toBe(false);
  });

  it('writes all output under <workspaceRoot>/<outputPath> when workspaceRoot is not cwd', async () => {
    const appRoot = path.join(root, 'apps/remote');
    const builder = await runEsBuildBuilder('federation.config.mjs', {
      workspaceRoot: appRoot,
      outputPath: 'dist-app',
      cachePath: 'node_modules/.cache/nf',
      adapterConfig: { plugins: [], frameworks: [] },
    });
    await builder.close();

    const outDir = path.join(appRoot, 'dist-app');
    const remoteEntry = JSON.parse(
      fs.readFileSync(path.join(outDir, 'remoteEntry.json'), 'utf-8')
    ) as FederationInfo;
    const { shared } = remoteEntry;
    const outFiles = [
      ...remoteEntry.exposes.map(e => e.outFileName),
      shared.find(s => s.packageName === 'tiny-dep')!.entries['tiny-dep']!,
      shared.find(s => s.packageName === '@fixture/ui')!.entries['@fixture/ui']!,
    ];
    for (const file of outFiles) {
      expect(fs.existsSync(path.join(outDir, file))).toBe(true);
    }
    // Before native-federation-core#156 the exposes landed in <cwd>/<outputPath>.
    expect(fs.existsSync(path.join(root, 'dist-app'))).toBe(false);
  });

  it('reads the shared mappings from <workspaceRoot>/tsconfig.json when tsConfig is not set', async () => {
    const appRoot = path.join(root, 'apps/tsdefault');
    const builder = await runEsBuildBuilder('federation.config.mjs', {
      workspaceRoot: appRoot,
      outputPath: 'dist',
      cachePath: 'node_modules/.cache/nf',
      adapterConfig: { plugins: [], frameworks: [] },
    });
    await builder.close();

    expect(builder.options.tsConfig).toBe(path.join(appRoot, 'tsconfig.json'));
    const ui = builder.federationInfo.shared.find(s => s.packageName === '@fixture/ui');
    const code = fs.readFileSync(path.join(appRoot, 'dist', ui!.entries['@fixture/ui']!), 'utf-8');
    expect(code).toContain('<TSCONFIG_JSON>');
    // Neither tsconfig.base.json (core's preference) nor the repo root's tsconfig (core's lookup
    // from cwd, mapping to libs/ui) may win.
    expect(code).not.toContain('<TSCONFIG_BASE>');
    expect(code).not.toContain('<ROOT_UI>');
  });

  describe('watch mode', () => {
    beforeEach(() => {
      fakeWatcher.options = undefined;
      fakeWatcher.added = [];
      fakeWatcher.closes = 0;
    });

    const watch = (options: Partial<BuilderModule.EsBuildBuilder['options']> = {}) =>
      runEsBuildBuilder('federation.watch.config.mjs', {
        workspaceRoot: root,
        outputPath: 'dist-watch',
        cachePath: 'node_modules/.cache/nf',
        tsConfig: 'tsconfig.json',
        adapterConfig: { plugins: [], frameworks: [] },
        watch: true,
        rebuildDelay: 0,
        ...options,
      });

    const change = (file: string) => fakeWatcher.options!.onChange!(file);
    const watched = (poll: boolean) =>
      fakeWatcher.added.filter(a => a.poll === poll).flatMap(a => a.paths);
    const posix = (p: string) => p.split(path.sep).join('/');

    it('watches the shared-mapping dirs and rebuilds for a file added there', async () => {
      const builder = await watch();
      try {
        expect(watched(false)).toContain(posix(path.join(root, 'libs/ui')));

        const added = posix(path.join(root, 'libs/ui/new-file.ts'));
        change(added);
        await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(1));
        expect(rebuilds.spy.mock.calls[0]![0]!.modifiedFiles).toEqual([added]);
      } finally {
        await builder.close();
      }
    });

    it('rebuilds an edited expose into a new output file', async () => {
      const source = path.join(root, 'src/watched.ts');
      const original = fs.readFileSync(source, 'utf-8');
      const builder = await watch();
      try {
        const outFileName = () =>
          builder.federationInfo.exposes.find(e => e.key === './watched')!.outFileName;
        const before = outFileName();

        fs.writeFileSync(source, original + `export const marker = () => '<EDITED>';\n`);
        change(posix(source));

        await vi.waitFor(
          () => {
            const after = outFileName();
            expect(after).not.toBe(before);
            expect(fs.readFileSync(path.join(root, 'dist-watch', after), 'utf-8')).toContain(
              '<EDITED>'
            );
          },
          { timeout: 5000 }
        );
      } finally {
        await builder.close();
        // The other watch specs build the same expose into the same output path.
        fs.writeFileSync(source, original);
      }
    });

    it('ignores changes under the output path', async () => {
      const builder = await watch();
      try {
        change(posix(path.join(root, 'dist-watch/remoteEntry.json')));
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(rebuilds.spy).not.toHaveBeenCalled();
      } finally {
        await builder.close();
      }
    });

    it('does not watch the workspace root for a root-level mapping, nor rebuild for node_modules', async () => {
      const builder = await runEsBuildBuilder('federation.watch-root.config.mjs', {
        workspaceRoot: root,
        outputPath: 'dist-watch-root',
        cachePath: 'node_modules/.cache/nf-watch-root',
        tsConfig: 'tsconfig.json',
        adapterConfig: { plugins: [], frameworks: [] },
        watch: true,
        rebuildDelay: 0,
      });
      try {
        expect(watched(false)).not.toContain(posix(root));
        // Still watched as a file, by the absolute path the adapter derives from esbuild's metafile.
        expect(watched(false)).toContain(posix(path.join(root, 'env.ts')));

        change(posix(path.join(root, 'node_modules/.cache/nf-watch-root/watch-root/x.json')));
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(rebuilds.spy).not.toHaveBeenCalled();

        change(posix(path.join(root, 'env.ts')));
        await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(1));
      } finally {
        await builder.close();
      }
    });

    it('polls linked shared packages and rebuilds when they change, with watchLinkedDeps', async () => {
      const builder = await watch({ watchLinkedDeps: true });
      try {
        const linkedDir = posix(path.join(root, 'checkouts/linked-dep'));
        expect(watched(true)).toEqual([linkedDir]);

        change(`${linkedDir}/index.js`);
        await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(1));
        expect(rebuilds.spy.mock.calls[0]![0]!.modifiedFiles).toEqual([`${linkedDir}/index.js`]);
      } finally {
        await builder.close();
      }
    });

    it('leaves linked shared packages unwatched by default, and says so', async () => {
      const notice = vi.spyOn(logger, 'notice');
      const builder = await watch();
      try {
        expect(watched(true)).toEqual([]);
        expect(notice).toHaveBeenCalledWith(expect.stringContaining("'watchLinkedDeps'"));
      } finally {
        await builder.close();
      }
    });

    // Stands in for a rebuild that is still running: like a real one, it only winds down a
    // moment after its signal aborts.
    const hangUntilAborted = (onSettled: () => void = () => undefined) =>
      rebuilds.spy.mockImplementationOnce(opts => {
        const { promise, reject } = Promise.withResolvers<never>();
        opts!.signal!.addEventListener('abort', () =>
          setTimeout(() => {
            onSettled();
            reject(new AbortedError('[spec] aborted'));
          }, 50)
        );
        return promise;
      });

    // Core only re-bundles a linked shared package when its files are in modifiedFiles, so the
    // rebuild that cancels another has to pick up the canceled one's files too.
    it('hands the files of an aborted rebuild to the rebuild that replaced it', async () => {
      const builder = await watch();
      try {
        const first = posix(path.join(root, 'checkouts/linked-dep/index.js'));
        const second = posix(path.join(root, 'src/watched.ts'));
        hangUntilAborted();

        change(first);
        await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(1));
        change(second);
        await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(2));

        expect(rebuilds.spy.mock.calls[1]![0]!.modifiedFiles!.sort()).toEqual(
          [first, second].sort()
        );
      } finally {
        await builder.close();
      }
    });

    it('waits for a running rebuild before close() resolves', async () => {
      const builder = await watch();
      let settled = false;
      hangUntilAborted(() => {
        settled = true;
      });

      change(posix(path.join(root, 'src/watched.ts')));
      await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(1));
      await builder.close();

      expect(settled).toBe(true);
    });

    it('closes the watcher once when close() is called repeatedly', async () => {
      const builder = await watch();

      const first = builder.close();
      const second = builder.close();
      expect(second).toBe(first);
      await first;
      await builder.close();

      expect(fakeWatcher.closes).toBe(1);
    });

    it('says why a rebuild failed, without verbose', async () => {
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const builder = await watch();
      try {
        rebuilds.spy.mockRejectedValueOnce(new Error('<REASON>'));
        change(posix(path.join(root, 'src/watched.ts')));
        await vi.waitFor(() =>
          expect(error).toHaveBeenCalledWith(expect.stringContaining('<REASON>'))
        );
      } finally {
        await builder.close();
        error.mockRestore();
      }
    });

    // esbuild and core both read it once.
    it('asks for a restart when the tsconfig changes', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const builder = await watch();
      try {
        expect(watched(false)).toContain(posix(path.join(root, 'tsconfig.json')));
        change(posix(path.join(root, 'tsconfig.json')));
        await vi.waitFor(() =>
          expect(warn).toHaveBeenCalledWith(expect.stringContaining('Restart the build'))
        );
      } finally {
        await builder.close();
        warn.mockRestore();
      }
    });

    // Core's watcher keeps every changed path until then.
    it('clears the watcher when it takes the changes', async () => {
      fakeWatcher.clears = 0;
      const builder = await watch();
      try {
        change(posix(path.join(root, 'src/watched.ts')));
        await vi.waitFor(() => expect(rebuilds.spy).toHaveBeenCalledTimes(1));
        expect(fakeWatcher.clears).toBe(1);
      } finally {
        await builder.close();
      }
    });

    // An open watcher keeps the process of a failed build alive.
    it('closes the watcher when the first build fails', async () => {
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      const closes = fakeWatcher.closes;
      const failing = {
        name: 'failing',
        setup: (build: PluginBuild) => void build.onStart(() => ({ errors: [{ text: '<FAIL>' }] })),
      };

      await expect(watch({ adapterConfig: { plugins: [failing] } })).rejects.toThrow('<FAIL>');
      expect(fakeWatcher.closes).toBe(closes + 1);
      error.mockRestore();
    });

    it('hands a custom watch port to the file watcher', async () => {
      const watcher = vi.fn();
      const builder = await watch({ watcher });
      try {
        expect(fakeWatcher.options!.watch).toBe(watcher);
      } finally {
        await builder.close();
      }
    });
  });
});
