import * as esbuild from 'esbuild';
import { createBareImportsPlugin } from './bare-imports-plugin.js';

async function bundle(contents: string, loader: 'js' | 'css', plugins: esbuild.Plugin[] = []) {
  // Whatever is not left bare ends up here, so nothing has to exist on disk.
  const resolved: esbuild.Plugin = {
    name: 'resolved',
    setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path }) => ({ path, namespace: 'resolved' }));
      build.onLoad({ filter: /.*/, namespace: 'resolved' }, () => ({ contents: '', loader }));
    },
  };
  const { outputFiles, metafile } = await esbuild.build({
    stdin: { contents, loader },
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    outdir: '/out',
    plugins: [
      ...plugins,
      createBareImportsPlugin(['react', 'buffer', '@org/*', '/assets/*', '*.png']),
      resolved,
    ],
  });
  return {
    text: outputFiles[0]!.text,
    inlined: Object.keys(metafile.inputs)
      .filter(input => input.startsWith('resolved:'))
      .map(input => input.slice('resolved:'.length)),
  };
}

describe('createBareImportsPlugin', () => {
  it.each(['react', 'react/jsx-runtime', '@org/ui', '@org/ui/button'])(
    'leaves an import of %s bare',
    async name => {
      const { text, inlined } = await bundle(`import '${name}'; import('${name}');`, 'js');

      expect(inlined).toEqual([]);
      expect(text).toContain(`import "${name}"`);
      expect(text).toContain(`import("${name}")`);
    }
  );

  it.each(['react-dom', './react', '@other/ui'])('bundles %s', async name => {
    expect((await bundle(`import '${name}';`, 'js')).inlined).toEqual([name]);
  });

  // `buffer/` asks for the npm package instead of the builtin; no import map lists that spelling.
  it('drops a trailing slash', async () => {
    const { text, inlined } = await bundle(`import 'buffer/';`, 'js');

    expect(inlined).toEqual([]);
    expect(text).toContain('import "buffer"');
  });

  it('bundles a stylesheet of a shared package', async () => {
    const { text, inlined } = await bundle(`@import 'react/style.css';`, 'css');

    expect(inlined).toEqual(['react/style.css']);
    expect(text).not.toContain('@import');
  });

  // Such a path is served as it is, unlike a package name, which a browser can't look up from CSS.
  it.each(['/assets/x.svg', './x.png'])(
    'leaves the external path %s in a stylesheet',
    async url => {
      const { text, inlined } = await bundle(`.a { background: url(${url}); }`, 'css');

      expect(inlined).toEqual([]);
      expect(text).toContain(`url(${url})`);
    }
  );

  it('lets a plugin before it redirect a shared name', async () => {
    const redirect: esbuild.Plugin = {
      name: 'redirect',
      setup: build =>
        build.onResolve({ filter: /^react$/ }, () => ({ path: 'own', namespace: 'resolved' })),
    };

    expect((await bundle(`import 'react';`, 'js', [redirect])).inlined).toEqual(['own']);
  });
});
