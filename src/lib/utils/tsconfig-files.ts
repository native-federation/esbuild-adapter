import { createRequire } from 'module';
import * as path from 'path';
import type * as TypeScript from 'typescript';

const require = createRequire(import.meta.url);

// The tsconfig and every file its `extends` chain leads to.
export function tsConfigFiles(tsConfig: string): string[] {
  // Here, as loading it is slow and importing this package shouldn't be.
  const ts = require('typescript') as typeof TypeScript;
  // esbuild and the analyzer report a missing or broken file.
  if (!ts.sys.fileExists(tsConfig)) return [tsConfig];

  const files = new Set([tsConfig]);
  const readFile = (file: string) => {
    // Resolving a package in `extends` reads its package.json as well.
    if (path.basename(file) !== 'package.json') files.add(path.resolve(file));
    return ts.sys.readFile(file);
  };
  const source = ts.readJsonConfigFile(tsConfig, readFile);
  // Only for the files it reads.
  ts.parseJsonSourceFileConfigFileContent(
    source,
    { ...ts.sys, readFile, readDirectory: () => [] },
    path.dirname(tsConfig),
    undefined,
    tsConfig
  );
  return [...files];
}
