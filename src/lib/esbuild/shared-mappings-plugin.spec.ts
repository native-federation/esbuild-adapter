import * as path from 'path';
import type { OnResolveArgs, OnResolveResult, PluginBuild } from 'esbuild';
import { createSharedMappingsPlugin } from './shared-mappings-plugin.js';

// Which import belongs to which mapping is core's to decide and to test; contract.spec.ts runs its
// resolver. This covers what the plugin asks it.
const importer = path.resolve('/workspace/src/main.ts');

function resolveWith(answer: string | null, args: Partial<OnResolveArgs>) {
  const resolver = vi.fn(() => answer);
  let hook!: (args: OnResolveArgs) => OnResolveResult;
  let filter!: RegExp;
  createSharedMappingsPlugin(resolver).setup({
    onResolve: (options: { filter: RegExp }, callback: typeof hook) => {
      filter = options.filter;
      hook = callback;
    },
  } as unknown as PluginBuild);

  const result = hook({
    kind: 'import-statement',
    namespace: 'file',
    resolveDir: path.dirname(importer),
    path: '../libs/ui/button',
    importer,
    ...args,
  } as OnResolveArgs);
  return { result, resolver, filter };
}

describe('createSharedMappingsPlugin', () => {
  // A lazy import that stayed relative would run the lib a second time (#32).
  it.each(['import-statement', 'dynamic-import'] as const)(
    'rewrites a relative %s to the name core gives',
    kind => {
      const { result, resolver } = resolveWith('@org/ui', { kind });

      expect(result).toEqual({ path: '@org/ui', external: true });
      expect(resolver).toHaveBeenCalledWith(path.resolve('/workspace/libs/ui/button'), importer);
    }
  );

  it('leaves an import alone when core gives no name', () => {
    expect(resolveWith(null, {}).result).toEqual({});
  });

  it.each([
    { name: 'a require()', args: { kind: 'require-call' } },
    { name: 'an @import in a stylesheet', args: { kind: 'import-rule' } },
    { name: 'an import from a plugin namespace', args: { namespace: 'virtual' } },
  ] as const)('does not ask about $name', ({ args }) => {
    const { result, resolver } = resolveWith('@org/ui', args);

    expect(result).toEqual({});
    expect(resolver).not.toHaveBeenCalled();
  });

  it('only looks at relative imports', () => {
    const { filter } = resolveWith(null, {});

    expect(filter.test('./button')).toBe(true);
    expect(filter.test('@org/ui')).toBe(false);
  });
});
