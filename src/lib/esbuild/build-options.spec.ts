import { execFileSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as url from 'url';
import type { NFBuildAdapterOptions } from '@softarc/native-federation/domain';
import type { EsBuildAdapterConfig } from '../domain/adapter-config.contract.js';
import { sharedBuildOptions, sharedPackageOptions, sourceBuildOptions } from './build-options.js';
import { resolveAdapterConfig } from './resolve-config.js';

// Options taken from core's request per build; core keys these itself, so they stay out of
// sharedPackageOptions and therefore out of the externals cache key. absWorkingDir is the
// workspace root, which the cache lives under anyway.
const REQUEST_PROVIDED = [
  'entryPoints',
  'outdir',
  'entryNames',
  'external',
  'splitting',
  'platform',
  'absWorkingDir',
];

const request = (overrides: Partial<NFBuildAdapterOptions> = {}): NFBuildAdapterOptions => ({
  entryPoints: [{ fileName: '/workspace/node_modules/foo/index.js', outName: 'foo.js' }],
  external: ['react'],
  outdir: '/workspace/dist',
  mappedPaths: {},
  kind: 'shared',
  // Still required by core's typings; the adapter reads only `kind`.
  isMappingOrExposed: false,
  hash: false,
  cache: { externals: [], bundlerCache: undefined, cachePath: '/workspace/.cache' },
  ...overrides,
});

const resolve = (config: Partial<EsBuildAdapterConfig> = {}) =>
  resolveAdapterConfig({ plugins: [], ...config });

const entryFiles = (options: esbuild.BuildOptions) =>
  (options.entryPoints as { in: string }[]).map(ep => ep.in);

describe('sharedBuildOptions', () => {
  // Guard for the externals cache key: an option added to sharedBuildOptions instead of to
  // sharedPackageOptions would silently escape the key and serve stale externals.
  it.each([true, false])('passes only keyed or request-provided options (dev=%s)', dev => {
    const config = resolve({ target: 'es2022', loader: { '.svg': 'text' } });
    const { fileReplacements, plugins, ...keyed } = sharedPackageOptions(config, dev);
    expect(fileReplacements).toEqual({});

    const {
      options: { plugins: passedPlugins, ...rest },
    } = sharedBuildOptions(request({ dev }), config, '/workspace');
    for (const key of REQUEST_PROVIDED) delete (rest as Record<string, unknown>)[key];
    // Only adds a report next to the output (entry names); the bundles are the same.
    expect(rest.metafile).toBe(true);
    delete rest.metafile;

    expect(rest).toEqual(keyed);
    expect(passedPlugins!.slice(1)).toEqual(plugins);
  });

  it('always runs the CommonJS plugin first', () => {
    const user = { name: 'user', setup: () => undefined };
    const { options } = sharedBuildOptions(request(), resolve({ plugins: [user] }), '/workspace');

    expect(options.plugins!.map(p => p.name)).toEqual(['commonjs', 'user']);
  });

  it('swaps the matching suffix of an entry point and keeps its prefix', () => {
    const config = resolve({
      fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' },
    });
    const { options } = sharedBuildOptions(request(), config, '/workspace');

    expect(entryFiles(options)).toEqual(['/workspace/src/foo-shim.js']);
  });

  // The adapter matches esbuild's metafile, which names the replacement file, against the
  // returned copies; core's own entry points must keep the original.
  it('returns replaced copies and leaves the entry points core hands in untouched', () => {
    const req = request();
    const config = resolve({
      fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' },
    });

    expect(sharedBuildOptions(req, config, '/workspace').entryPoints).toEqual([
      { fileName: '/workspace/src/foo-shim.js', outName: 'foo.js' },
    ]);
    expect(req.entryPoints[0]!.fileName).toBe('/workspace/node_modules/foo/index.js');
  });

  // Keys used to be regexes, so a '.' matched any character.
  it('matches replacement keys literally', () => {
    const config = resolve({ fileReplacements: { 'foo/index.js': 'shim.js' } });
    const { options } = sharedBuildOptions(
      request({ entryPoints: [{ fileName: '/workspace/foo/index-js', outName: 'foo.js' }] }),
      config,
      '/workspace'
    );

    expect(entryFiles(options)).toEqual(['/workspace/foo/index-js']);
  });

  // `endsWith` alone would let `react/index.js` swap preact's entry.
  it('only matches whole path segments', () => {
    const config = resolve({ fileReplacements: { 'foo/index.js': 'shim.js' } });
    const { options } = sharedBuildOptions(
      request({
        entryPoints: [{ fileName: '/workspace/node_modules/xfoo/index.js', outName: 'x.js' }],
      }),
      config,
      '/workspace'
    );

    expect(entryFiles(options)).toEqual(['/workspace/node_modules/xfoo/index.js']);
  });

  it('matches a key that is the whole entry path', () => {
    const config = resolve({
      fileReplacements: { '/workspace/node_modules/foo/index.js': '/shim.js' },
    });
    const { options } = sharedBuildOptions(request(), config, '/workspace');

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
    const { options } = sharedBuildOptions(request(), config, '/workspace');

    expect(entryFiles(options)).toEqual(['/workspace/node_modules/foo/user.js']);
  });

  it('matches Windows entry paths', () => {
    const config = resolve({
      fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' },
    });
    const { options } = sharedBuildOptions(
      request({
        entryPoints: [{ fileName: 'C:\\ws\\node_modules\\foo\\index.js', outName: 'foo.js' }],
      }),
      config,
      'C:\\ws'
    );

    expect(entryFiles(options)).toEqual(['C:/ws/src/foo-shim.js']);
  });

  it('appends framework extensions to the npm defaults without duplicates', () => {
    const config = resolve({ frameworks: [{ name: 'fw', resolveExtensions: ['.js', '.vue'] }] });

    expect(sharedBuildOptions(request(), config, '/workspace').options.resolveExtensions).toEqual([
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
      const { options } = sharedBuildOptions(
        request({
          dev,
          external: [],
          entryPoints: [
            { fileName: path.join(root, 'node_modules/env-dep/index.js'), outName: 'env-dep.js' },
          ],
          outdir: path.join(root, 'dist'),
        }),
        resolve(),
        root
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
    const { options } = sourceBuildOptions(
      request({
        kind: 'exposed',
        tsConfigPath: '/workspace/tsconfig.json',
      }),
      resolve({ define: { BUILD_ID: '"42"' }, preserveSymlinks: true }),
      '/workspace'
    );

    expect(options).toMatchObject({
      define: { BUILD_ID: '"42"' },
      preserveSymlinks: true,
      tsconfig: '/workspace/tsconfig.json',
      metafile: true,
    });
  });

  it('adds the shared-mappings plugin only when there are mappings', () => {
    const user = { name: 'user', setup: () => undefined };
    const names = (mappedPaths: NFBuildAdapterOptions['mappedPaths']) =>
      sourceBuildOptions(
        request({ kind: 'exposed', mappedPaths }),
        resolve({ plugins: [user] }),
        '/workspace'
      ).options.plugins!.map(p => p.name);

    // User plugins keep the first say on a require(), as they had before the CommonJS plugin.
    expect(names({})).toEqual(['commonjs-stubs', 'user', 'commonjs']);
    expect(names({ '/workspace/libs/ui/index.ts': '@fixture/ui' })).toEqual([
      'commonjs-stubs',
      'nf-shared-mappings',
      'user',
      'commonjs',
    ]);
  });

  it('applies no file replacements', () => {
    const req = request({ kind: 'exposed' });
    const { options, entryPoints } = sourceBuildOptions(
      req,
      resolve({ fileReplacements: { 'node_modules/foo/index.js': 'src/foo-shim.js' } }),
      '/workspace'
    );

    expect(entryFiles(options)).toEqual(['/workspace/node_modules/foo/index.js']);
    expect(entryPoints).toBe(req.entryPoints);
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
    async function run(
      legacy: string,
      overrides: Partial<NFBuildAdapterOptions> = {},
      config: Partial<EsBuildAdapterConfig> = {}
    ): Promise<string> {
      write('src/exposed.ts', `import legacy from '${legacy}';\nconsole.log(legacy.v);\n`);
      const { options } = sourceBuildOptions(
        request({
          kind: 'exposed',
          entryPoints: [{ fileName: path.join(root, 'src/exposed.ts'), outName: 'exposed.js' }],
          external: ['shared-lib', '@fixture/ui', 'dotted.js'],
          mappedPaths: { [path.join(root, 'libs/ui/index.ts')]: '@fixture/ui' },
          outdir: path.join(root, 'dist'),
          ...overrides,
        }),
        resolve(config),
        root
      );
      const { outputFiles } = await esbuild.build({ ...options, logLevel: 'silent' });
      write('dist/exposed.mjs', outputFiles!.find(f => f.path.endsWith('.js'))!.text);

      const runner = path.join(root, 'runner.mjs');
      const built = url.pathToFileURL(path.join(root, 'dist/exposed.mjs')).href;
      fs.writeFileSync(runner, `await import(${JSON.stringify(built)});\n`);
      return execFileSync(process.execPath, [runner], { encoding: 'utf8', stdio: 'pipe' }).trim();
    }

    it.each([true, false])('gives it a shared package (dev=%s)', async dev => {
      expect(await run('legacy-shared', { dev })).toBe('shared-lib');
    });

    it('gives it a shared mapping', async () => {
      expect(await run('legacy-mapping')).toBe('@fixture/ui');
    });

    it('gives it a builtin on node', async () => {
      expect(await run('legacy-node', { platform: 'node' })).toBe('/');
    });

    it('gives it a builtin that esbuild does not know', async () => {
      expect(await run('legacy-readline', { platform: 'node' })).toBe('function');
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

      expect(await run('legacy-dotted', {}, { plugins: [user] })).toBe('dotted.js');
      expect(seen).toContain('dotted.js');
      expect(seen.filter(p => p.startsWith('esm:'))).toEqual([]);
    });

    // As an import, the missing subpath would stop the whole module from loading.
    it('leaves an unlisted subpath to fail when it is required', async () => {
      expect(await run('legacy-optional')).toBe('fallback');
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
      expect(await run('legacy-shared', {}, { plugins: [user] })).toBe('from the user plugin');
    });
  });
});
