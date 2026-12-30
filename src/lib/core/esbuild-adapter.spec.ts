import type * as esbuildTypes from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { NFBundleKind, NFBundleOptions } from '@softarc/native-federation/domain';
import { AbortedError } from '@softarc/native-federation/internal';
import type { EsBuildAdapterConfig } from '../domain/adapter-config.contract.js';
import { createEsBuildAdapter } from './esbuild-adapter.js';

// esbuild pins its working dir when it is first loaded, so a chdir inside a test can't show the
// cwd dependence; assert what reaches esbuild and what the adapter makes of its metafile instead.
const metafileInputs = {
  'src/exposed.ts': {},
  'libs/ui/index.ts': {},
  // Virtual modules from the commonjs plugin and esbuild itself; not files to watch.
  'nf-cjs-external:react': {},
  '<define:process.env.NODE_ENV>': {},
};

vi.mock('esbuild', async importOriginal => ({
  ...(await importOriginal<typeof esbuildTypes>()),
  context: vi.fn(async () => ({
    rebuild: vi.fn(async () => ({
      outputFiles: [],
      metafile: { inputs: metafileInputs, outputs: {} },
    })),
    cancel: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  })),
  stop: vi.fn(async () => undefined),
}));

const esbuild = await import('esbuild');

const workspaceRoot = path.resolve('/workspace/apps/remote');

const setupOptions = (kind: NFBundleKind, entry = 'src/exposed.ts'): NFBundleOptions => ({
  entryPoints: [{ fileName: path.join(workspaceRoot, entry), outName: 'exposed.js' }],
  bareImports: [],
  outdir: path.join(workspaceRoot, 'dist'),
  kind,
  chunks: true,
});

describe('createEsBuildAdapter', () => {
  beforeEach(() => {
    vi.mocked(esbuild.context).mockClear();
    vi.mocked(esbuild.stop).mockClear();
  });

  const contextAt = async (i: number) =>
    (await vi.mocked(esbuild.context).mock.results[i]!.value) as {
      rebuild: ReturnType<typeof vi.fn>;
      cancel: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
    };

  // Output names hash the entry paths relative to esbuild's working dir. Only the shared options
  // define NODE_ENV, which tells the two apart.
  it.each([
    ['shared', true],
    ['mapping', false],
    ['exposed', false],
  ] as const)(
    'runs the %s options from the workspace root (defines NODE_ENV: %s)',
    async (kind, definesNodeEnv) => {
      const adapter = createEsBuildAdapter({ plugins: [], frameworks: [] }, { workspaceRoot });
      await adapter.setup('bundle', setupOptions(kind));

      const options = vi.mocked(esbuild.context).mock.calls[0]![0];
      expect(options.absWorkingDir).toBe(workspaceRoot);
      expect(options.define?.['process.env.NODE_ENV'] !== undefined).toBe(definesNodeEnv);
    }
  );

  // esbuild rejects a relative absWorkingDir.
  it('resolves a relative workspace root against cwd', async () => {
    const adapter = createEsBuildAdapter(
      { plugins: [], frameworks: [] },
      { workspaceRoot: 'apps/remote' }
    );
    await adapter.setup('bundle', setupOptions('exposed'));

    expect(vi.mocked(esbuild.context).mock.calls[0]![0].absWorkingDir).toBe(
      path.resolve('apps/remote')
    );
  });

  // Core hands these to the watcher and matches its changes against them.
  it.each(['shared', 'mapping', 'exposed'] as const)(
    'reports the files a %s bundle read as absolute paths, the tsconfig included',
    async kind => {
      const adapter = createEsBuildAdapter(
        { plugins: [] },
        { workspaceRoot, tsConfig: 'tsconfig.json' }
      );
      await adapter.setup('bundle', setupOptions(kind));

      expect((await adapter.build('bundle')).inputs).toEqual([
        path.join(workspaceRoot, 'src/exposed.ts'),
        path.join(workspaceRoot, 'libs/ui/index.ts'),
        path.join(workspaceRoot, 'tsconfig.json'),
      ]);
    }
  );

  // esbuild's metafile names a replaced shared entry by its replacement file, not by core's.
  it('names the entry of a shared bundle built from a replacement file', async () => {
    const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-esbuild-adapter-'));
    const adapter = createEsBuildAdapter(
      { plugins: [], fileReplacements: { 'src/exposed.ts': 'src/shim.js' } },
      { workspaceRoot }
    );
    await adapter.setup('bundle', { ...setupOptions('shared'), outdir });
    (await contextAt(0)).rebuild.mockResolvedValueOnce({
      outputFiles: [{ path: '/virtual/exposed.js', contents: new Uint8Array() }],
      metafile: {
        inputs: {},
        outputs: { 'dist/exposed.js': { entryPoint: 'src/shim.js', imports: [] } },
      },
    });

    try {
      expect((await adapter.build('bundle')).outputs).toEqual([
        { fileName: path.join(outdir, 'exposed.js'), kind: 'entry', entry: 'exposed.js' },
      ]);
    } finally {
      fs.rmSync(outdir, { recursive: true, force: true });
    }
  });

  it('does not modify the config it is given', () => {
    const config: EsBuildAdapterConfig = { plugins: [] };
    createEsBuildAdapter(config, { workspaceRoot });

    expect(config).toEqual({ plugins: [] });
  });

  // Core skips dispose(name) when a shared build throws, so the next setup must not reuse the
  // context it left behind.
  it('replaces the context when a bundle is set up again', async () => {
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    await adapter.setup('bundle', setupOptions('shared', 'src/old.ts'));
    await adapter.setup('bundle', setupOptions('shared', 'src/new.ts'));

    expect(vi.mocked(esbuild.context)).toHaveBeenCalledTimes(2);
    expect((await contextAt(0)).dispose).toHaveBeenCalledOnce();
    expect(vi.mocked(esbuild.context).mock.calls[1]![0].entryPoints).toEqual([
      { in: path.join(workspaceRoot, 'src/new.ts'), out: 'exposed' },
    ]);

    await adapter.build('bundle');
    expect((await contextAt(1)).rebuild).toHaveBeenCalledOnce();
  });

  // The esbuild service is shared by every context in the process, other builders included.
  it('disposes its contexts but leaves the esbuild service running', async () => {
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    await adapter.setup('a', setupOptions('exposed'));
    await adapter.setup('b', setupOptions('shared'));
    await adapter.dispose();

    expect((await contextAt(0)).dispose).toHaveBeenCalledOnce();
    expect((await contextAt(1)).dispose).toHaveBeenCalledOnce();
    expect(esbuild.stop).not.toHaveBeenCalled();
    await expect(adapter.build('a')).rejects.toThrow('No context found');
  });

  // Core runs the separate shared bundles with Promise.all; when one fails, the builder disposes
  // the adapter while its siblings are still waiting on esbuild.context().
  it('disposes a context that finishes setting up after the adapter was disposed', async () => {
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    const late = {
      rebuild: vi.fn(),
      cancel: vi.fn(async () => undefined),
      dispose: vi.fn(async () => undefined),
    };
    const { promise, resolve } = Promise.withResolvers<typeof late>();
    vi.mocked(esbuild.context).mockImplementationOnce(
      () => promise as unknown as ReturnType<typeof esbuild.context>
    );

    const setup = adapter.setup('late', setupOptions('shared'));
    await vi.waitFor(() => expect(esbuild.context).toHaveBeenCalledOnce());
    await adapter.dispose();
    resolve(late);

    await expect(setup).rejects.toBeInstanceOf(AbortedError);
    expect(late.dispose).toHaveBeenCalledOnce();
    await expect(adapter.build('late')).rejects.toThrow('No context found');
  });

  it('keeps working for setups started after a dispose', async () => {
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    await adapter.dispose();
    await adapter.setup('bundle', setupOptions('exposed'));

    await expect(adapter.build('bundle')).resolves.toMatchObject({ outputs: [] });
  });

  it('ignores disposing a bundle that does not exist', async () => {
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    await expect(adapter.dispose('missing')).resolves.toBeUndefined();
  });

  it('cancels the esbuild rebuild and reports an abort when the signal fires', async () => {
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    await adapter.setup('bundle', setupOptions('exposed'));
    const ctx = await contextAt(0);
    const controller = new AbortController();
    ctx.rebuild.mockImplementationOnce(async () => {
      controller.abort();
      // esbuild's own wording; the adapter must not depend on it.
      throw new Error('The build was canceled');
    });

    await expect(adapter.build('bundle', { signal: controller.signal })).rejects.toBeInstanceOf(
      AbortedError
    );
    expect(ctx.cancel).toHaveBeenCalledOnce();
  });

  it('writes nothing for a rebuild that finished after an abort', async () => {
    const outdir = path.join(os.tmpdir(), `nf-esbuild-aborted-${process.pid}`);
    const adapter = createEsBuildAdapter({ plugins: [] }, { workspaceRoot });
    await adapter.setup('bundle', { ...setupOptions('exposed'), outdir });
    const ctx = await contextAt(0);
    const controller = new AbortController();
    ctx.rebuild.mockImplementationOnce(async () => {
      controller.abort();
      return {
        outputFiles: [{ path: '/virtual/exposed.js', contents: new Uint8Array() }],
        metafile: { inputs: metafileInputs, outputs: {} },
      };
    });

    await expect(adapter.build('bundle', { signal: controller.signal })).rejects.toBeInstanceOf(
      AbortedError
    );
    expect(fs.existsSync(outdir)).toBe(false);
  });
});
