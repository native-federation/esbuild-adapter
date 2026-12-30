import * as path from 'path';
import type * as esbuild from 'esbuild';

export type OutputKind = 'chunk' | 'asset' | { entry: string };

const CHUNK_IMPORTS = new Set(['import-statement', 'dynamic-import']);

// Keyed by base name, as outputs are written flat. An entry keeps its `out` name; esbuild adds a
// hash to every other name, also to that of a lazy module called like an entry.
export function classifyOutputs(
  { outputs }: esbuild.Metafile,
  outNames: readonly string[]
): Map<string, OutputKind> {
  const outNameOf = new Map(outNames.map(name => [`${path.parse(name).name}.js`, name]));
  const kinds = new Map<string, OutputKind>();
  const queue: string[] = [];

  for (const [file, { entryPoint }] of Object.entries(outputs)) {
    const entry = entryPoint && outNameOf.get(path.basename(file));
    if (!entry) continue;
    kinds.set(path.basename(file), { entry });
    queue.push(file);
  }

  // From the entries on, as a web worker and its own split files are assets.
  while (queue.length > 0) {
    for (const { path: file, kind } of outputs[queue.pop()!]!.imports) {
      const name = path.basename(file);
      // A copied file is imported too, one from the 'file' loader under a kind of its own.
      if (!outputs[file] || !CHUNK_IMPORTS.has(kind) || !name.endsWith('.js')) continue;
      if (kinds.has(name)) continue;
      kinds.set(name, 'chunk');
      queue.push(file);
    }
  }
  return kinds;
}

// The stylesheets esbuild names after their entry, without a hash. By base name.
export function entryStylesheets({ outputs }: esbuild.Metafile): Set<string> {
  const names = Object.values(outputs).flatMap(({ entryPoint, cssBundle }) =>
    entryPoint && cssBundle ? [path.basename(cssBundle)] : []
  );
  return new Set(names);
}

export function bundleInputs({ inputs }: esbuild.Metafile, workingDir: string): string[] {
  return Object.keys(inputs)
    .filter(input => !isVirtualInput(input))
    .map(input => path.resolve(workingDir, input));
}

// Inputs from a plugin namespace ('nf-cjs-external:react') or esbuild itself ('<stdin>') aren't
// files; a Windows drive letter ('C:/...') is.
function isVirtualInput(input: string): boolean {
  return input.startsWith('<') || /^[^/\\]{2,}:/.test(input);
}
