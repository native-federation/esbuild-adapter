import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getDefaultCachePath, toDiskCase } from '@softarc/native-federation/internal';
import type * as InternalModule from '@softarc/native-federation/internal';
import { normalizeBuilderOptions } from './normalize-options.js';

vi.mock('@softarc/native-federation/internal', async importOriginal => ({
  ...(await importOriginal<typeof InternalModule>()),
  toDiskCase: vi.fn((p: string) => p),
}));

describe('normalizeBuilderOptions', () => {
  it('throws when outputPath is missing', () => {
    expect(() => normalizeBuilderOptions({ outputPath: '' })).toThrow(/outputPath is required/);
  });

  it('applies defaults', () => {
    const result = normalizeBuilderOptions({ outputPath: 'dist' });

    expect(result).toEqual({
      workspaceRoot: process.cwd(),
      outputPath: 'dist',
      tsConfig: path.join(process.cwd(), 'tsconfig.json'),
      cachePath: getDefaultCachePath(process.cwd()),
      entryPoints: undefined,
      dev: false,
      watch: false,
      watchLinkedDeps: false,
      watcher: undefined,
      verbose: false,
      rebuildDelay: 50,
      adapterConfig: { plugins: [] },
    });
  });

  it('passes watchLinkedDeps and the watch port through', () => {
    const watcher = vi.fn();
    expect(
      normalizeBuilderOptions({ outputPath: 'dist', watchLinkedDeps: true, watcher })
    ).toMatchObject({ watchLinkedDeps: true, watcher });
  });

  it('resolves workspaceRoot against cwd and cachePath against workspaceRoot', () => {
    const result = normalizeBuilderOptions({
      outputPath: 'dist',
      workspaceRoot: 'apps/remote',
      cachePath: '.cache/nf',
    });

    const expectedRoot = path.resolve(process.cwd(), 'apps/remote');
    expect(result.workspaceRoot).toBe(expectedRoot);
    expect(result.cachePath).toBe(path.join(expectedRoot, '.cache/nf'));
  });

  // Core passes tsConfig to esbuild unchanged, and esbuild resolves a relative one against cwd.
  it('resolves tsConfig against workspaceRoot', () => {
    const result = normalizeBuilderOptions({
      outputPath: 'dist',
      workspaceRoot: 'apps/remote',
      tsConfig: 'tsconfig.app.json',
    });

    expect(result.tsConfig).toBe(path.resolve(process.cwd(), 'apps/remote/tsconfig.app.json'));
  });

  describe('without a tsConfig', () => {
    let root: string;
    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-tsconfig-'));
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it('defaults to tsconfig.json in workspaceRoot', () => {
      fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
      expect(normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: root }).tsConfig).toBe(
        path.join(root, 'tsconfig.json')
      );
    });

    it.each([
      {
        name: 'the nearest one above the federation config',
        files: ['tsconfig.json', 'apps/a/tsconfig.json'],
        expected: 'apps/a/tsconfig.json',
      },
      {
        name: 'one between the config and the workspace root',
        files: ['apps/tsconfig.json'],
        expected: 'apps/tsconfig.json',
      },
      { name: 'a jsconfig.json', files: ['jsconfig.json'], expected: 'jsconfig.json' },
      {
        name: 'tsconfig.json over jsconfig.json',
        files: ['jsconfig.json', 'tsconfig.json'],
        expected: 'tsconfig.json',
      },
    ])('finds $name', ({ files, expected }) => {
      fs.mkdirSync(path.join(root, 'apps/a'), { recursive: true });
      for (const file of files) fs.writeFileSync(path.join(root, file), '{}');

      expect(
        normalizeBuilderOptions(
          { outputPath: 'dist', workspaceRoot: root },
          'apps/a/federation.config.mjs'
        ).tsConfig
      ).toBe(path.join(root, expected));
    });

    it('does not look above the workspace root', () => {
      fs.writeFileSync(path.join(root, 'tsconfig.json'), '{}');
      fs.mkdirSync(path.join(root, 'app'));

      expect(
        normalizeBuilderOptions(
          { outputPath: 'dist', workspaceRoot: path.join(root, 'app') },
          '../federation.config.mjs'
        ).tsConfig
      ).toBeUndefined();
    });

    // An explicit path to a missing file fails the build.
    it('leaves it unset when there is none', () => {
      expect(
        normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: root }).tsConfig
      ).toBeUndefined();
    });
  });

  it('keeps an absolute tsConfig as-is', () => {
    const tsConfig = path.resolve('/tmp/other/tsconfig.json');
    expect(
      normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: 'apps/remote', tsConfig })
        .tsConfig
    ).toBe(tsConfig);
  });

  it('keeps an absolute cachePath as-is', () => {
    const cachePath = path.resolve('/tmp/nf-cache');
    expect(
      normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: 'apps/remote', cachePath })
        .cachePath
    ).toBe(cachePath);
  });

  // Core empties `<cachePath>/<name>` on a minor update, which can be a source folder here.
  it.each(['.', './', '..', '../..', path.resolve('/workspace/app'), path.resolve('/')])(
    'rejects the cachePath %s, which contains the workspace root',
    cachePath => {
      expect(() =>
        normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: '/workspace/app', cachePath })
      ).toThrow(/cachePath .* contains the workspace root/);
    }
  );

  it('rejects an ancestor whose child folder name starts with ".."', () => {
    expect(() =>
      normalizeBuilderOptions({
        outputPath: 'dist',
        workspaceRoot: '/workspace/..hidden/app',
        cachePath: '..',
      })
    ).toThrow(/contains the workspace root/);
  });

  it.each([
    ['..foo', '/workspace/app/..foo'],
    ['../..foo', '/workspace/..foo'],
    ['../app-cache', '/workspace/app-cache'],
  ])(
    'accepts the cachePath %s, which does not contain the workspace root',
    (cachePath, expected) => {
      expect(
        normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: '/workspace/app', cachePath })
          .cachePath
      ).toBe(path.resolve(expected));
    }
  );

  // The root is re-cased, so an absolute cachePath typed like the shell's cwd differs from it.
  it('rejects the workspace root in another spelling than the one on disk', () => {
    const shellRoot = path.resolve('/tmp/ws');
    const diskRoot = path.resolve('/tmp/WS');
    vi.mocked(toDiskCase).mockImplementation(p => (p === shellRoot ? diskRoot : p));

    try {
      expect(() =>
        normalizeBuilderOptions({
          outputPath: 'dist',
          workspaceRoot: shellRoot,
          cachePath: shellRoot,
        })
      ).toThrow(/contains the workspace root/);
    } finally {
      vi.mocked(toDiskCase).mockImplementation(p => p);
    }
  });

  it('keeps an absolute workspaceRoot as-is', () => {
    const root = path.resolve('/tmp/some-workspace');
    expect(normalizeBuilderOptions({ outputPath: 'dist', workspaceRoot: root }).workspaceRoot).toBe(
      root
    );
  });

  // Core re-cases the root it builds from, so the adapter's own derived paths must agree with it.
  it('derives workspaceRoot, cachePath and tsConfig from the on-disk spelling of the root', () => {
    const shellRoot = path.resolve('/tmp/ws');
    const diskRoot = path.resolve('/tmp/WS');
    vi.mocked(toDiskCase).mockImplementationOnce(p => (p === shellRoot ? diskRoot : p));

    const result = normalizeBuilderOptions({
      outputPath: 'dist',
      workspaceRoot: shellRoot,
      cachePath: '.cache/nf',
      tsConfig: 'tsconfig.app.json',
    });

    expect(toDiskCase).toHaveBeenCalledWith(shellRoot);
    expect(result.workspaceRoot).toBe(diskRoot);
    expect(result.cachePath).toBe(path.join(diskRoot, '.cache/nf'));
    expect(result.tsConfig).toBe(path.join(diskRoot, 'tsconfig.app.json'));
  });

  it.each([
    ['projectName', 'remote', /'name' in the federation config/],
    ['packageJson', 'package.json', /fromPackageJson/],
    ['cacheExternalArtifacts', false, /delete the cache folder/],
  ])('names the replacement of the removed option %s', (option, value, hint) => {
    expect(() => normalizeBuilderOptions({ outputPath: 'dist', [option]: value })).toThrow(hint);
    expect(() =>
      normalizeBuilderOptions({ outputPath: 'dist', [option]: undefined })
    ).not.toThrow();
  });

  it('passes explicit values through', () => {
    const adapterConfig = { plugins: [] };
    const result = normalizeBuilderOptions({
      outputPath: 'dist',
      tsConfig: 'tsconfig.app.json',
      entryPoints: ['src/main.ts'],
      dev: true,
      watch: true,
      verbose: true,
      rebuildDelay: 200,
      adapterConfig,
    });

    expect(result).toMatchObject({
      entryPoints: ['src/main.ts'],
      dev: true,
      watch: true,
      verbose: true,
      rebuildDelay: 200,
    });
    expect(result.adapterConfig).toBe(adapterConfig);
  });
});
