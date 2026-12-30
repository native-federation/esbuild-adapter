import * as fs from 'fs';
import * as path from 'path';
import type * as esbuild from 'esbuild';
import type { NFBundleOutput } from '@softarc/native-federation/domain';
import type { OutputKind } from '../esbuild/bundle-result.js';

export function writeResult(
  outputFiles: esbuild.OutputFile[],
  outdir: string,
  kinds: Map<string, OutputKind>
): NFBundleOutput[] {
  if (outputFiles.length > 0) {
    fs.mkdirSync(outdir, { recursive: true });
  }
  // Flattening to the basename can write one path twice; core rejects a file reported twice.
  const written = new Map<string, NFBundleOutput>();
  for (const outFile of outputFiles) {
    const name = path.basename(outFile.path);
    const fileName = path.join(outdir, name);
    fs.writeFileSync(fileName, outFile.contents);
    const kind = kinds.get(name) ?? 'asset';
    written.set(
      fileName,
      typeof kind === 'string' ? { fileName, kind } : { fileName, kind: 'entry', entry: kind.entry }
    );
  }

  return [...written.values()];
}
