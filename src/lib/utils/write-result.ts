import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type * as esbuild from 'esbuild';
import type { NFBundleOutput } from '@softarc/native-federation/domain';
import type { OutputKind } from '../esbuild/bundle-result.js';

export function writeResult(
  outputFiles: esbuild.OutputFile[],
  outdir: string,
  kinds: Map<string, OutputKind>,
  toHash: ReadonlySet<string> = new Set()
): NFBundleOutput[] {
  if (outputFiles.length > 0) {
    fs.mkdirSync(outdir, { recursive: true });
  }
  // Flattening to the basename can write one path twice; core rejects a file reported twice.
  const written = new Map<string, NFBundleOutput>();
  for (const outFile of withHashedNames(outputFiles, toHash)) {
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

type WrittenFile = Pick<esbuild.OutputFile, 'path' | 'contents'>;

// Core names entries and chunks by content, but leaves a stylesheet its name.
function withHashedNames(files: esbuild.OutputFile[], toHash: ReadonlySet<string>): WrittenFile[] {
  const hashed = new Map(
    files
      .filter(file => toHash.has(path.basename(file.path)))
      .map(({ path: file, contents }) => {
        const hash = createHash('sha256').update(contents).digest('hex').slice(0, 8);
        const { name, ext } = path.parse(file);
        return [path.basename(file), `${name}-${hash}${ext}`];
      })
  );

  return files.map(file => {
    const name = path.basename(file.path);
    const newName = hashed.get(name);
    if (newName) {
      const css = Buffer.from(file.contents).toString();
      const contents = Buffer.from(
        css.replace(`sourceMappingURL=${name}.map`, `sourceMappingURL=${newName}.map`)
      );
      return { path: newName, contents };
    }
    const owner = name.endsWith('.map') && hashed.get(name.slice(0, -'.map'.length));
    return owner ? { path: `${owner}.map`, contents: file.contents } : file;
  });
}
