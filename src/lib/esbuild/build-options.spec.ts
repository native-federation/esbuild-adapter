import { execFileSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as url from 'url';
import type { NFBundleOptions } from '@softarc/native-federation/domain';
import type {
  EsBuildAdapterConfig,
  EsBuildAdapterOptions,
} from '../domain/adapter-config.contract.js';
import { sharedBuildOptions, sharedPackageOptions, sourceBuildOptions } from './build-options.js';
import { resolveAdapterConfig } from './resolve-config.js';

// Options taken from core's request per build; core keys these itself, so they stay out of
// sharedPackageOptions and therefore out of the shared cache key. absWorkingDir is the
// workspace root, which the cache lives under anyway.
const REQUEST_PROVIDED = [
  'entryPoints',
  'outdir',
  'entryNames',
  'splitting',
  'platform',
  'absWorkingDir',
];

const request = (overrides: Partial<NFBundleOptions> = {}): NFBundleOptions => ({
  entryPoints: [{ fileName: '/workspace/node_modules/foo/index.js', outName: 'foo.js' }],
  bareImports: ['react'],
  outdir: '/workspace/dist',
  kind: 'shared',
  chunks: true,
  ...overrides,
});

const resolve = (config: Partial<EsBuildAdapterConfig> = {}) =>
  resolveAdapterConfig({ plugins: [], ...config });

const run: EsBuildAdapterOptions = { workspaceRoot: '/workspace' };

const entryFiles = (options: esbuild.BuildOptions) =>
  (options.entryPoints as { in: string }[]).map(ep => ep.in);

describe('sharedBuildOptions', () => {
  // Guard for the externals cache key: an option added to sharedBuildOptions instead of to
  // sharedPackageOptions would silently escape the key and serve stale externals.
  it.each([true, false])('passes only keyed or request-provided options (dev=%s)', dev => {
    const config = resolve({ target: 'es2022', loader: { '.svg': 'text' } });
    const { fileReplacements, plugins, ...keyed } = sharedPackageOptions(config, dev);
    expect(fileReplacements).toEqual({});

    const { plugins: passedPlugins, ...rest } = sharedBuildOptions(request(), config, {
      ...run,
      dev,
    });
    for (const key of REQUEST_PROVIDED) delete (rest as Record<string, unknown>)[key];
    // Only adds a report next to the output (entry names); the bundles are the same.
    expect(rest.metafile).toBe(true);
    delete rest.metafile;

    expect(rest).toEqual(keyed);
    expect(passedPlugins!.slice(1, -1)).toEqual(plugins);
  });

  it('runs the user plugins between the CommonJS and the bare imports plugin', () => {
    const user = { name: 'user', setup: () => undefined };
    const options = sharedBuildOptions(request(), resolve({ plugins: [user] }), run);

    expect(options.plugins!.map(p => p.name)).toEqual(['commonjs', 'user', 'nf-bare-imports']);
  });

  it('swaps the matching suffix of an entry point and keeps its prefix', () => {
    const config = resolve({
      fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' },
    });
    const options = sharedBuildOptions(request(), config, run);

    expect(entryFiles(options)).toEqual(['/workspace/src/foo-shim.js']);
  });

  it('leaves the entry points core hands in untouched', () => {
    const req = request();
    sharedBuildOptions(
      req,
      resolve({ fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' } }),
      run
    );

    expect(req.entryPoints[0]!.fileName).toBe('/workspace/node_modules/foo/index.js');
  });

  // Keys used to be regexes, so a '.' matched any character.
  it('matches replacement keys literally', () => {
    const config = resolve({ fileReplacements: { 'foo/index.js': 'shim.js' } });
    const options = sharedBuildOptions(
      request({ entryPoints: [{ fileName: '/workspace/foo/index-js', outName: 'foo.js' }] }),
      config,
      run
    );

    expect(entryFiles(options)).toEqual(['/workspace/foo/index-js']);
  });

  // `endsWith` alone would let `react/index.js` swap preact's entry.
  it('only matches whole path segments', () => {
    const config = resolve({ fileReplacements: { 'foo/index.js': 'shim.js' } });
    const options = sharedBuildOptions(
      request({
        entryPoints: [{ fileName: '/workspace/node_modules/xfoo/index.js', outName: 'x.js' }],
      }),
      config,
      run
    );

    expect(entryFiles(options)).toEqual(['/workspace/node_modules/xfoo/index.js']);
  });

  it('matches a key that is the whole entry path', () => {
    const config = resolve({
      fileReplacements: { '/workspace/node_modules/foo/index.js': '/shim.js' },
    });
    const options = sharedBuildOptions(request(), config, run);

    expect(entryFiles(options)).toEqual(['/shim.js']);
  });

  // The user key is the shorter one here, so neither first nor longest match would pick it.
  it('lets a user replacement beat a framework key matching the same file', () => {
    const config = resolve({
      frameworks: [
        {
          name: 'fw',
          fileReplacements: { prod: { 'node_modules/foo/index.js': 'node_modules/foo/fw.js' } },
        },
      ],
      fileReplacements: { 'foo/index.js': 'foo/user.js' },
    });
    const options = sharedBuildOptions(request(), config, run);

    expect(entryFiles(options)).toEqual(['/workspace/node_modules/foo/user.js']);
  });

  it('matches Windows entry paths', () => {
    const config = resolve({
      fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' },
    });
    const options = sharedBuildOptions(
      request({
        entryPoints: [{ fileName: 'C:\\ws\\node_modules\\foo\\index.js', outName: 'foo.js' }],
      }),
      config,
      { workspaceRoot: 'C:\\ws' }
    );

    expect(entryFiles(options)).toEqual(['C:/ws/src/foo-shim.js']);
  });

  it('appends framework extensions to the npm defaults without duplicates', () => {
    const config = resolve({ frameworks: [{ name: 'fw', resolveExtensions: ['.js', '.vue'] }] });

    expect(sharedBuildOptions(request(), config, run).resolveExtensions).toEqual([
      '.mjs',
      '.js',
      '.cjs',
      '.vue',
    ]);
  });

  // React's index.js picks its CJS build behind `process.env.NODE_ENV`; the define alone has to
  // keep the other build out of the bundle, which is why no framework swaps those files.
  describe('NODE_ENV entry branches', () => {
    let root: string;

    beforeAll(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-env-')));
      const pkg = path.join(root, 'node_modules/env-dep');
      fs.mkdirSync(path.join(pkg, 'cjs'), { recursive: true });
      fs.writeFileSync(
        path.join(pkg, 'index.js'),
        [
          `'use strict';`,
          `if (process.env.NODE_ENV === 'production') {`,
          `  module.exports = require('./cjs/env-dep.production.js');`,
          `} else {`,
          `  module.exports = require('./cjs/env-dep.development.js');`,
          `}`,
          '',
        ].join('\n')
      );
      fs.writeFileSync(path.join(pkg, 'cjs/env-dep.production.js'), `exports.mode = '<PROD>';\n`);
      fs.writeFileSync(path.join(pkg, 'cjs/env-dep.development.js'), `exports.mode = '<DEV>';\n`);
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    it.each([
      [true, '<DEV>', '<PROD>'],
      [false, '<PROD>', '<DEV>'],
    ])('bundles only the matching build (dev=%s)', async (dev, kept, dropped) => {
      const options = sharedBuildOptions(
        request({
          bareImports: [],
          entryPoints: [
            { fileName: path.join(root, 'node_modules/env-dep/index.js'), outName: 'env-dep.js' },
          ],
          outdir: path.join(root, 'dist'),
        }),
        resolve(),
        { workspaceRoot: root, dev }
      );
      const result = await esbuild.build({ ...options, sourcemap: false });
      const code = result.outputFiles!.map(f => f.text).join('\n');

      expect(code).toContain(kept);
      expect(code).not.toContain(dropped);
    });
  });
});

describe('sourceBuildOptions', () => {
  it('passes define, preserveSymlinks and the tsconfig, and records a metafile', () => {
    const options = sourceBuildOptions(
      request({ kind: 'exposed' }),
      resolve({ define: { BUILD_ID: '"42"' }, preserveSymlinks: true }),
      { ...run, tsConfig: '/workspace/tsconfig.json' }
    );

    expect(options).toMatchObject({
      define: { BUILD_ID: '"42"' },
      preserveSymlinks: true,
      tsconfig: '/workspace/tsconfig.json',
      metafile: true,
    });
  });

  it('splits shared code only when core asks for chunks', () => {
    const splitting = (chunks: boolean) =>
      sourceBuildOptions(request({ kind: 'exposed', chunks }), resolve(), run).splitting;

    expect(splitting(true)).toBe(true);
    expect(splitting(false)).toBe(false);
  });

  it('adds the shared-mappings plugin only when there are mappings', () => {
    const user = { name: 'user', setup: () => undefined };
    const names = (overrides: Partial<NFBundleOptions>) =>
      sourceBuildOptions(
        request({ kind: 'exposed', ...overrides }),
        resolve({ plugins: [user] }),
        run
      ).plugins!.map(p => p.name);

    // User plugins keep the first say on a require(), as they had before the CommonJS plugin.
    expect(names({})).toEqual(['commonjs-stubs', 'user', 'commonjs', 'nf-bare-imports']);
    expect(names({ resolveMappingImport: () => null })).toEqual([
      'commonjs-stubs',
      'nf-shared-mappings',
      'user',
      'commonjs',
      'nf-bare-imports',
    ]);
  });

  describe('a require() of an unlisted subpath in a shared package', () => {
    const build = (plugins: esbuild.Plugin[]) => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-subpath-')));
      fs.writeFileSync(path.join(root, 'lib.js'), `module.exports = require('react/sub');\n`);
      return esbuild
        .build({
          ...sharedBuildOptions(
            request({
              entryPoints: [{ fileName: path.join(root, 'lib.js'), outName: 'lib.js' }],
              outdir: path.join(root, 'dist'),
            }),
            resolve({ plugins }),
            { workspaceRoot: root }
          ),
          logLevel: 'silent',
        })
        .finally(() => fs.rmSync(root, { recursive: true, force: true }));
    };

    // Else the build is green and only the browser tells.
    it('warns, and says how to fix it', async () => {
      const { warnings } = await build([]);

      expect(warnings.map(w => w.text)).toEqual([
        expect.stringContaining("add 'react/sub' to 'externals'"),
      ]);
    });

    it('is left to a user plugin that handles it', async () => {
      const own: esbuild.Plugin = {
        name: 'own',
        setup(b) {
          b.onResolve({ filter: /^react\/sub$/ }, () => ({ path: 'own', namespace: 'own' }));
          b.onLoad({ filter: /.*/, namespace: 'own' }, () => ({
            contents: `module.exports = '<OWN>'`,
          }));
        },
      };
      const { warnings, outputFiles } = await build([own]);

      expect(warnings).toEqual([]);
      expect(outputFiles![0]!.text).toContain('<OWN>');
    });
  });

  it('applies no file replacements', () => {
    const req = request({ kind: 'exposed' });
    const options = sourceBuildOptions(
      req,
      resolve({ fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' } }),
      run
    );

    expect(entryFiles(options)).toEqual(['/workspace/node_modules/foo/index.js']);
  });

  // Core's analyzer reads no aliases without a tsconfig, so esbuild must not find some either: the
  // package behind one would be inlined instead of shared.
  it('does not let esbuild find a tsconfig that core does not know of', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-tsconfig-')));
    try {
      fs.writeFileSync(
        path.join(root, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { paths: { alias: ['./target.ts'] } } })
      );
      fs.writeFileSync(path.join(root, 'target.ts'), `export const v = 1;\n`);
      fs.writeFileSync(path.join(root, 'index.ts'), `export * from 'alias';\n`);
      const buildWith = (tsConfig?: string) =>
        esbuild.build({
          ...sourceBuildOptions(
            request({
              kind: 'exposed',
              entryPoints: [{ fileName: path.join(root, 'index.ts'), outName: 'index.js' }],
              outdir: path.join(root, 'dist'),
            }),
            resolve(),
            { workspaceRoot: root, tsConfig }
          ),
          logLevel: 'silent',
        });

      await expect(buildWith(path.join(root, 'tsconfig.json'))).resolves.toBeDefined();
      await expect(buildWith()).rejects.toThrow(/Could not resolve "alias"/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // `legacy-*` are CommonJS packages that aren't shared, so they are inlined.
  describe('require() in an inlined CommonJS package', () => {
    let root: string;

    const write = (file: string, contents: string) => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), contents);
    };

    beforeAll(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-source-')));
      for (const name of ['shared-lib', '@fixture/ui', 'dotted.js']) {
        write(
          `node_modules/${name}/package.json`,
          JSON.stringify({ name, exports: { '.': './index.mjs' } })
        );
        write(`node_modules/${name}/index.mjs`, `export const v = '${name}';\n`);
      }
      write('node_modules/legacy-shared/index.js', `exports.v = require('shared-lib').v;\n`);
      write('node_modules/legacy-mapping/index.js', `exports.v = require('@fixture/ui').v;\n`);
      write(
        'node_modules/legacy-optional/index.js',
        `exports.v = 'fallback';\ntry { exports.v = require('shared-lib/sub').v; } catch {}\n`
      );
      write('node_modules/legacy-dotted/index.js', `exports.v = require('dotted.js').v;\n`);
      write(
        'node_modules/legacy-readline/index.js',
        `exports.v = 'fallback';\ntry { exports.v = typeof require('readline/promises').Readline; } catch {}\n`
      );
      write('node_modules/legacy-node/index.js', `exports.v = require('path').posix.sep;\n`);
    });

    afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

    // In its own process: Vitest has a global `require`, which esbuild's shim would use.
    async function runLegacy(
      legacy: string,
      overrides: Partial<NFBundleOptions> = {},
      config: Partial<EsBuildAdapterConfig> = {},
      dev = false
    ): Promise<string> {
      write('src/exposed.ts', `import legacy from '${legacy}';\nconsole.log(legacy.v);\n`);
      const options = sourceBuildOptions(
        request({
          kind: 'exposed',
          entryPoints: [{ fileName: path.join(root, 'src/exposed.ts'), outName: 'exposed.js' }],
          bareImports: ['shared-lib', '@fixture/ui', 'dotted.js'],
          resolveMappingImport: () => null,
          outdir: path.join(root, 'dist'),
          ...overrides,
        }),
        resolve(config),
        { workspaceRoot: root, dev }
      );
      const { outputFiles } = await esbuild.build({ ...options, logLevel: 'silent' });
      write('dist/exposed.mjs', outputFiles!.find(f => f.path.endsWith('.js'))!.text);

      const runner = path.join(root, 'runner.mjs');
      const built = url.pathToFileURL(path.join(root, 'dist/exposed.mjs')).href;
      fs.writeFileSync(runner, `await import(${JSON.stringify(built)});\n`);
      return execFileSync(process.execPath, [runner], { encoding: 'utf8', stdio: 'pipe' }).trim();
    }

    it.each([true, false])('gives it a shared package (dev=%s)', async dev => {
      expect(await runLegacy('legacy-shared', {}, {}, dev)).toBe('shared-lib');
    });

    it('gives it a shared mapping', async () => {
      expect(await runLegacy('legacy-mapping')).toBe('@fixture/ui');
    });

    it('gives it a builtin on node', async () => {
      expect(await runLegacy('legacy-node', { platform: 'node' })).toBe('/');
    });

    it('gives it a builtin that esbuild does not know', async () => {
      expect(await runLegacy('legacy-readline', { platform: 'node' })).toBe('function');
    });

    // e.g. `chart.js`, which such a hook would read as a file.
    it('keeps the internal modules out of the hooks of a user plugin', async () => {
      const seen: string[] = [];
      const user: esbuild.Plugin = {
        name: 'user',
        setup(build) {
          build.onResolve({ filter: /.*/ }, args => void seen.push(args.path));
          build.onLoad({ filter: /\.[jt]sx?$/ }, args => ({
            contents: fs.readFileSync(args.path, 'utf8'),
            loader: 'ts',
          }));
        },
      };

      expect(await runLegacy('legacy-dotted', {}, { plugins: [user] })).toBe('dotted.js');
      expect(seen).toContain('dotted.js');
      expect(seen.filter(p => p.startsWith('esm:'))).toEqual([]);
    });

    // As an import, the missing subpath would stop the whole module from loading.
    it('leaves an unlisted subpath to fail when it is required', async () => {
      expect(await runLegacy('legacy-optional')).toBe('fallback');
    });

    it('lets a user plugin answer the require() first', async () => {
      const user: esbuild.Plugin = {
        name: 'user',
        setup(build) {
          build.onResolve({ filter: /^shared-lib$/ }, ({ kind }) =>
            kind === 'require-call' ? { path: 'own', namespace: 'user' } : undefined
          );
          build.onLoad({ filter: /.*/, namespace: 'user' }, () => ({
            contents: `exports.v = 'from the user plugin';`,
          }));
        },
      };
      expect(await runLegacy('legacy-shared', {}, { plugins: [user] })).toBe(
        'from the user plugin'
      );
    });
  });
});
