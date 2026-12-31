import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { MappingImportResolver } from '@softarc/native-federation/domain';
import { createSharedMappingsPlugin } from './shared-mappings-plugin.js';

// Which import belongs to which mapping is core's to decide and to test; contract.spec.ts runs its
// resolver. This covers what the plugin asks it, on real files: core gets what esbuild resolves.
let ws: string;

const abs = (file: string) => path.join(ws, file);

function write(file: string, contents: string): void {
  fs.mkdirSync(path.dirname(abs(file)), { recursive: true });
  fs.writeFileSync(abs(file), contents);
}

beforeAll(() => {
  ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-shared-mappings-')));
  write('libs/ui/button.ts', `export const button = 'the-button';\n`);
  write('libs/ui/legacy.cjs', `exports.legacy = 'the-legacy';\n`);
  write('libs/ui/theme.css', `.ui { color: red; }\n`);
  // A built library, as ng-packagr writes it: the entry file is not in the folder an import names.
  write('built/kit/package.json', JSON.stringify({ module: 'fesm2022/kit.mjs' }));
  write('built/kit/fesm2022/kit.mjs', `export const kit = 'the-kit';\n`);
});

afterAll(() => fs.rmSync(ws, { recursive: true, force: true }));

async function bundle(
  entry: string,
  contents: string,
  { answer = '@org/ui' as string | null, plugins = [] as esbuild.Plugin[] } = {}
) {
  write(entry, contents);
  const resolver = vi.fn<MappingImportResolver>(() => answer);
  const { outputFiles } = await esbuild.build({
    absWorkingDir: ws,
    entryPoints: [abs(entry)],
    bundle: true,
    write: false,
    format: 'esm',
    outdir: abs('out'),
    logLevel: 'silent',
    external: ['@org/ui'],
    // First, as in build-options.ts.
    plugins: [createSharedMappingsPlugin(resolver), ...plugins],
  });
  return { text: outputFiles[0]!.text, resolver };
}

describe('createSharedMappingsPlugin', () => {
  // A lazy import that stayed relative would run the lib a second time (#32).
  it.each([
    ['import-statement', `import { button } from '../libs/ui/button';\nconsole.log(button);\n`],
    ['dynamic-import', `import('../libs/ui/button');\n`],
  ])('rewrites a relative %s to the name core gives', async (kind, source) => {
    const { text, resolver } = await bundle('src/main.ts', source);

    expect(text).toContain(kind === 'dynamic-import' ? 'import("@org/ui")' : 'from "@org/ui"');
    expect(text).not.toContain('the-button');
    expect(resolver).toHaveBeenCalledExactlyOnceWith(abs('libs/ui/button.ts'), abs('src/main.ts'));
  });

  // Core tells a library by the folder of its entry file, which the folder above is not part of.
  it('asks about the file that an import of a folder leads to', async () => {
    const { text, resolver } = await bundle(
      'src/main.ts',
      `import { kit } from '../built/kit';\nconsole.log(kit);\n`,
      { answer: '@org/kit' }
    );

    expect(resolver).toHaveBeenCalledExactlyOnceWith(
      abs('built/kit/fesm2022/kit.mjs'),
      abs('src/main.ts')
    );
    expect(text).toContain('from "@org/kit"');
    expect(text).not.toContain('the-kit');
  });

  it('leaves an import alone when core gives no name', async () => {
    const { text, resolver } = await bundle(
      'src/main.ts',
      `import { button } from '../libs/ui/button';\nconsole.log(button);\n`,
      { answer: null }
    );

    expect(resolver).toHaveBeenCalledOnce();
    expect(text).toContain('the-button');
    expect(text).not.toContain('@org/ui');
  });

  it.each([
    {
      name: 'a require()',
      entry: 'src/main.ts',
      source: `console.log(require('../libs/ui/legacy.cjs'));\n`,
    },
    {
      name: 'an @import in a stylesheet',
      entry: 'src/main.css',
      source: `@import '../libs/ui/theme.css';\n`,
    },
    {
      name: 'a package',
      entry: 'src/main.ts',
      source: `import { button } from '@org/ui';\nconsole.log(button);\n`,
    },
  ])('does not ask about $name', async ({ entry, source }) => {
    expect((await bundle(entry, source)).resolver).not.toHaveBeenCalled();
  });

  it('does not ask about an import from a plugin namespace', async () => {
    const virtual: esbuild.Plugin = {
      name: 'virtual',
      setup(build) {
        build.onResolve({ filter: /^virtual:/ }, ({ path }) => ({ path, namespace: 'virtual' }));
        build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
          contents: `import { button } from '../libs/ui/button';\nconsole.log(button);\n`,
          resolveDir: abs('src'),
        }));
      },
    };
    const { text, resolver } = await bundle('src/main.ts', `import 'virtual:entry';\n`, {
      plugins: [virtual],
    });

    expect(resolver).not.toHaveBeenCalled();
    expect(text).toContain('the-button');
  });

  // The user's plugins come after this one, and what they resolve is theirs.
  it.each([
    {
      name: 'its own namespace',
      resolved: { path: 'generated', namespace: 'generated' },
      expected: 'the-generated',
    },
    {
      name: 'an external',
      resolved: { path: './generated.js', external: true },
      expected: 'from "./generated.js"',
    },
  ])('does not ask about what a plugin resolves to $name', async ({ resolved, expected }) => {
    const generated: esbuild.Plugin = {
      name: 'generated',
      setup(build) {
        build.onResolve({ filter: /generated$/ }, () => resolved);
        build.onLoad({ filter: /.*/, namespace: 'generated' }, () => ({
          contents: `export const generated = 'the-generated';\n`,
        }));
      },
    };
    const { text, resolver } = await bundle(
      'src/main.ts',
      `import { generated } from '../libs/ui/generated';\nconsole.log(generated);\n`,
      { plugins: [generated] }
    );

    expect(resolver).not.toHaveBeenCalled();
    expect(text).toContain(expected);
  });

  // An empty object would be an answer: esbuild then asks no later plugin.
  it('asks about the file a later plugin replaces an import with, and leaves it to that plugin', async () => {
    write('libs/ui/button.prod.ts', `export const button = 'the-prod-button';\n`);
    const replace: esbuild.Plugin = {
      name: 'replace',
      setup(build) {
        build.onResolve({ filter: /\/button$/ }, () => ({ path: abs('libs/ui/button.prod.ts') }));
      },
    };
    const { text, resolver } = await bundle(
      'src/main.ts',
      `import { button } from '../libs/ui/button';\nconsole.log(button);\n`,
      { answer: null, plugins: [replace] }
    );

    expect(resolver).toHaveBeenCalledExactlyOnceWith(
      abs('libs/ui/button.prod.ts'),
      abs('src/main.ts')
    );
    expect(text).toContain('the-prod-button');
  });

  it('leaves an import that leads to no file to esbuild, which reports it once', async () => {
    const resolver = vi.fn<MappingImportResolver>(() => '@org/ui');
    write('src/main.ts', `import '../libs/ui/missing';\n`);

    const failure = await esbuild
      .build({
        absWorkingDir: ws,
        entryPoints: [abs('src/main.ts')],
        bundle: true,
        write: false,
        logLevel: 'silent',
        plugins: [createSharedMappingsPlugin(resolver)],
      })
      .catch((error: esbuild.BuildFailure) => error);

    expect((failure as esbuild.BuildFailure).errors.map(e => e.text)).toEqual([
      'Could not resolve "../libs/ui/missing"',
    ]);
    expect(resolver).not.toHaveBeenCalled();
  });
});
