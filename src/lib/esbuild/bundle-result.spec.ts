import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as esbuild from 'esbuild';
import { bundleInputs, classifyOutputs } from './bundle-result.js';

// Runs real esbuild with the options sourceBuildOptions sets, so the metafile shape is its own.
let ws: string;

function writeSources(files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ws, name)), { recursive: true });
    fs.writeFileSync(path.join(ws, name), text);
  }
}

async function build(entries: Record<string, string>, options: esbuild.BuildOptions = {}) {
  const result = await esbuild.build({
    entryPoints: Object.entries(entries).map(([outName, file]) => ({
      in: path.join(ws, file),
      out: path.parse(outName).name,
    })),
    outdir: path.join(ws, 'dist'),
    absWorkingDir: ws,
    entryNames: '[name]',
    write: false,
    metafile: true,
    bundle: true,
    splitting: true,
    format: 'esm',
    logLevel: 'silent',
    ...options,
  });
  const kinds = classifyOutputs(result.metafile!, Object.keys(entries));
  const all = result.outputFiles!.map(f => path.basename(f.path));
  return {
    metafile: result.metafile!,
    kinds,
    chunks: all.filter(name => kinds.get(name) === 'chunk'),
    rest: all.filter(name => !kinds.has(name)),
    text: (name: string) => result.outputFiles!.find(f => path.basename(f.path) === name)!.text,
  };
}

beforeEach(() => {
  // realpath: macOS hands out /var/... tmp dirs that are symlinks to /private/var/...
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-bundle-result-')));
});

afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

describe('classifyOutputs', () => {
  // core#193: the shared chunk was once published as `./chunk`.
  it('tells an exposed `chunk` from the split chunk', async () => {
    writeSources({
      'src/shared.ts': 'export const shared = () => "shared";',
      'src/chunk.ts': 'import { shared } from "./shared"; export const chunk = shared();',
      'src/other.ts': 'import { shared } from "./shared"; export const other = shared();',
    });

    const { kinds, chunks, text } = await build({
      'chunk.js': 'src/chunk.ts',
      'other.js': 'src/other.ts',
    });

    expect(kinds.get('chunk.js')).toEqual({ entry: 'chunk.js' });
    expect(text('chunk.js')).toContain('// src/chunk.ts');
    expect(chunks).toEqual([expect.stringMatching(/^chunk-[A-Z2-7]{8}\.js$/)]);
  });

  // esbuild gives a lazy module an entryPoint and its file's name, like an entry.
  it('reports a lazy module as a chunk, also when it is called like an entry', async () => {
    writeSources({
      'src/lazy/other.ts': 'export const lazy = 1;',
      'src/main.ts': 'export const load = () => import("./lazy/other");',
      'src/other.ts': 'export const other = 1;',
    });

    const { kinds, chunks, text } = await build({
      'main.js': 'src/main.ts',
      'other.js': 'src/other.ts',
    });

    expect(kinds.get('other.js')).toEqual({ entry: 'other.js' });
    expect(text('other.js')).toContain('// src/other.ts');
    expect(chunks).toEqual([expect.stringMatching(/^other-[A-Z2-7]{8}\.js$/)]);
  });

  it('tells apart one file exposed under two names', async () => {
    writeSources({ 'src/cmp.ts': 'export const cmp = 1;' });

    const { kinds } = await build({ 'Cmp.js': 'src/cmp.ts', 'Cmp_2.js': 'src/cmp.ts' });

    expect(kinds.get('Cmp.js')).toEqual({ entry: 'Cmp.js' });
    expect(kinds.get('Cmp_2.js')).toEqual({ entry: 'Cmp_2.js' });
  });

  it('leaves stylesheets, source maps and copied files as assets', async () => {
    writeSources({
      'src/styled.ts':
        'import "./styled.css"; import logo from "./logo.svg"; import tool from "./tool.wasm.js"; export { logo, tool };',
      'src/styled.css': '.a { color: red; }',
      'src/logo.svg': '<svg/>',
      'src/tool.wasm.js': 'copied',
    });

    const { kinds, rest } = await build(
      { 'styled.js': 'src/styled.ts' },
      { sourcemap: true, loader: { '.svg': 'copy', '.wasm.js': 'file' } }
    );

    expect([...kinds.keys()]).toEqual(['styled.js']);
    expect(rest.sort()).toEqual([
      expect.stringMatching(/^logo-.*\.svg$/),
      'styled.css',
      'styled.css.map',
      'styled.js.map',
      expect.stringMatching(/^tool\.wasm-.*\.js$/),
    ]);
  });

  it('matches an entry reached through a symlink', async () => {
    writeSources({ 'linked-real/lnk.ts': 'export const linked = 1;' });
    fs.symlinkSync(path.join(ws, 'linked-real'), path.join(ws, 'linked'), 'junction');

    const { kinds } = await build({ 'linked.js': 'linked/lnk.ts' });

    expect(kinds.get('linked.js')).toEqual({ entry: 'linked.js' });
  });
});

describe('bundleInputs', () => {
  it('gives absolute paths and leaves out what is no file', async () => {
    writeSources({
      'src/a.ts': 'import "virtual:x"; export * from "./b";',
      'src/b.ts': 'export const b = 1;',
    });
    const virtual: esbuild.Plugin = {
      name: 'virtual',
      setup(build) {
        build.onResolve({ filter: /^virtual:/ }, args => ({
          path: args.path,
          namespace: 'virtual',
        }));
        build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
          contents: 'globalThis.x = 1',
        }));
      },
    };

    const { metafile } = await build({ 'a.js': 'src/a.ts' }, { plugins: [virtual] });

    expect(bundleInputs(metafile, ws).sort()).toEqual([
      path.join(ws, 'src/a.ts'),
      path.join(ws, 'src/b.ts'),
    ]);
  });
});
