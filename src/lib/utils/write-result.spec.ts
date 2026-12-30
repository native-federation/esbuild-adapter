import type * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OutputKind } from '../esbuild/bundle-result.js';
import { writeResult } from './write-result.js';

const outputFile = (filePath: string, text: string) =>
  ({ path: filePath, contents: new TextEncoder().encode(text) }) as esbuild.OutputFile;

let outdir: string;

beforeEach(() => {
  outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-write-result-'));
});

afterEach(() => {
  fs.rmSync(outdir, { recursive: true, force: true });
});

describe('writeResult', () => {
  // Outputs are flattened to their basename, so nested outputs with one name land on one path;
  // core rejects a file reported twice.
  it('returns one result per written path', () => {
    const files = [outputFile('/out/a/same.js', 'first'), outputFile('/out/b/same.js', 'last')];

    const written = writeResult(files, outdir, new Map([['same.js', 'chunk']]));

    expect(written).toEqual([{ fileName: path.join(outdir, 'same.js'), kind: 'chunk' }]);
    expect(fs.readFileSync(path.join(outdir, 'same.js'), 'utf8')).toBe('last');
  });

  it('reports the kind of each file, and an unclassified one as an asset', () => {
    const files = [
      outputFile('/out/chunk.js', 'entry'),
      outputFile('/out/chunk-BBBBBBBB.js', 'split chunk'),
      outputFile('/out/chunk.js.map', '{}'),
    ];

    const written = writeResult(
      files,
      outdir,
      new Map<string, OutputKind>([
        ['chunk.js', { entry: 'chunk.js' }],
        ['chunk-BBBBBBBB.js', 'chunk'],
      ])
    );

    expect(written).toEqual([
      { fileName: path.join(outdir, 'chunk.js'), kind: 'entry', entry: 'chunk.js' },
      { fileName: path.join(outdir, 'chunk-BBBBBBBB.js'), kind: 'chunk' },
      { fileName: path.join(outdir, 'chunk.js.map'), kind: 'asset' },
    ]);
  });

  // Core leaves an asset its name, so without a hash a browser could keep the old one.
  it('names a stylesheet by its content, and its source map after it', () => {
    const write = (css: string) =>
      writeResult(
        [
          outputFile('/out/a.css', `${css}\n/*# sourceMappingURL=a.css.map */\n`),
          outputFile('/out/a.css.map', '{}'),
          outputFile('/out/a.js', 'entry'),
        ],
        outdir,
        new Map([['a.js', { entry: 'a.js' }]]),
        new Set(['a.css'])
      ).map(({ fileName }) => path.basename(fileName));

    const [css, map, js] = write('.a {}');
    expect(css).toMatch(/^a-[0-9a-f]{8}\.css$/);
    expect(map).toBe(`${css}.map`);
    expect(js).toBe('a.js');
    expect(fs.readFileSync(path.join(outdir, css!), 'utf8')).toContain(`sourceMappingURL=${map} `);
    expect(write('.a {}')[0]).toBe(css);
    expect(write('.b {}')[0]).not.toBe(css);
  });
});
