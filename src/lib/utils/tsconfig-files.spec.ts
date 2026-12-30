import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { tsConfigFiles } from './tsconfig-files.js';

let root: string;

const write = (file: string, contents: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), contents);
};
const filesOf = (file: string) =>
  tsConfigFiles(path.join(root, file)).map(f => path.relative(root, f).split(path.sep).join('/'));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nf-tsconfig-files-')));
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('tsConfigFiles', () => {
  it('follows extends, through arrays, comments and packages', () => {
    write(
      'apps/a/tsconfig.json',
      `{ /* app */ "extends": ["../../tsconfig.base.json", "preset"], }`
    );
    write('tsconfig.base.json', `{ "extends": "./tsconfig.root" }`);
    write('tsconfig.root.json', '{}');
    write('node_modules/preset/package.json', `{ "name": "preset", "version": "1.0.0" }`);
    write('node_modules/preset/tsconfig.json', '{}');

    expect(filesOf('apps/a/tsconfig.json').sort()).toEqual([
      'apps/a/tsconfig.json',
      'node_modules/preset/tsconfig.json',
      'tsconfig.base.json',
      'tsconfig.root.json',
    ]);
  });

  // The analyzer and esbuild name the problem.
  it('does not throw on a missing or broken file', () => {
    write('broken.json', '{ "extends": ');

    expect(filesOf('missing.json')).toEqual(['missing.json']);
    expect(filesOf('broken.json')).toEqual(['broken.json']);
  });
});
