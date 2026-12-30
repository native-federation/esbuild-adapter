import type { Plugin } from 'esbuild';

type HookResult = { watchFiles?: string[] } | null | undefined;

// The metafile lists what esbuild loaded, not the `watchFiles` a plugin reports.
export function recordWatchFiles(plugins: Plugin[], record: (file: string) => void): Plugin[] {
  const recording =
    <A, R extends HookResult>(hook: (args: A) => R | Promise<R>) =>
    async (args: A): Promise<R> => {
      const result = await hook(args);
      result?.watchFiles?.forEach(record);
      return result;
    };

  return plugins.map(plugin => ({
    name: plugin.name,
    setup: build =>
      plugin.setup({
        ...build,
        onResolve: (options, hook) => build.onResolve(options, recording(hook)),
        onLoad: (options, hook) => build.onLoad(options, recording(hook)),
      }),
  }));
}
