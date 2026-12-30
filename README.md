# @softarc/native-federation-esbuild

[![npm version](https://img.shields.io/npm/v/@softarc/native-federation-esbuild)](https://www.npmjs.com/package/@softarc/native-federation-esbuild)
[![npm downloads](https://img.shields.io/npm/dm/@softarc/native-federation-esbuild)](https://www.npmjs.com/package/@softarc/native-federation-esbuild)
[![license](https://img.shields.io/npm/l/@softarc/native-federation-esbuild)](https://github.com/native-federation/esbuild-adapter/blob/main/LICENSE.md)

The esbuild adapter for **Native Federation**: the mental model of Module Federation, implemented on browser standards (ES modules and import maps) for Micro Frontends and plugin-based architectures.

📖 **[Documentation](https://native-federation.com/docs/v4/adapters/esbuild/)**

> [!NOTE]
> This is a **prerelease of v5**. Coming from v4? See [Migrating from v4](#migrating-from-v4). The linked documentation still describes v4. On Angular? Use the [Angular adapter](https://native-federation.com/docs/v4/angular-adapter/) instead.

## Features

- **Framework-agnostic** — plugs the [core builder](https://native-federation.com/docs/v4/core/) into esbuild for React, Preact, Lit or plain TypeScript; no CLI wrapper or framework coupling.
- **Framework presets** — bundle per-framework esbuild settings (file replacements, loaders, `resolveExtensions`, esbuild plugins) into one value. React needs none.
- **CommonJS just works** — a CJS `require()` of another shared package becomes a real ESM import instead of a shim that throws in the browser; everything else uses esbuild's own interop.
- **Watch mode** — a debounced, cancellable rebuild queue that only re-bundles what changed.

## Quick start

Install the adapter next to its peer dependency, core. It needs Node 22 or later:

```bash
npm i -D @softarc/native-federation@5.0.0-next.7 @softarc/native-federation-esbuild@5.0.0-next.0
```

Describe what the application shares and exposes in `federation.config.mjs`:

```js
import { withNativeFederation, fromPackageJson } from '@softarc/native-federation/config';

export default withNativeFederation({
  name: 'mfe1',
  exposes: { './component': './src/component.tsx' },
  shared: fromPackageJson('package.json', { singleton: true, strictVersion: true }),
});
```

Then drive the build from a small script:

```js
import { runEsBuildBuilder } from '@softarc/native-federation-esbuild';

const dev = process.argv.includes('--dev');

const federation = await runEsBuildBuilder('federation.config.mjs', {
  outputPath: 'dist',
  tsConfig: 'tsconfig.json',
  entryPoints: ['src/component.tsx'],
  dev,
  watch: dev,
});

if (!dev) await federation.close();
```

The resulting `remoteEntry.json` is loaded at runtime by the [orchestrator](https://native-federation.com/docs/v4/orchestrator/). The [Getting Started](https://native-federation.com/docs/v4/adapters/esbuild/getting-started/) guide walks through a complete React remote and host page, and the [playground](https://github.com/native-federation/playground) has runnable examples.

`tsConfig` defaults to the nearest `tsconfig.json` or `jsconfig.json`, from the folder of the federation config up to the workspace root. Core and esbuild both read path aliases from it; without one, aliases and compiler options such as `jsx` are not applied. In watch mode, restart the build after changing it or a file it extends. If your `tsconfig.json` only has `references`, as in Vite's template, pass the one with the compiler options, such as `tsconfig.app.json`.

Watch mode notices a new file in the folder of an exposed file, unless that folder is the workspace root or has its own `node_modules`. Keep exposed files in a folder such as `src`, or save the importing file again.

In production, the stylesheet of an exposed module gets a hash in its name (`a-1a2b3c4d.css`), and `remoteEntry.json` doesn't list it. Look the name up in the output folder instead of linking to a fixed one.

Shared packages don't get your tsconfig. If one is linked from its source files and uses path aliases or JSX, build it first and share the built files, or it may bundle its own copy of a package such as React.

## Migrating from v4

The federation config changes with core 5. Core names the replacement when it finds an old option, and its [migration guide](https://native-federation.com/docs/v5/migration) covers them all. In this package:

| v4                                                                                        | v5                                                                                                                     |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `REACT_SKIP_LIST`, `ESBUILD_SKIP_LIST`, and the imports `/config` and `/frameworks/react` | Remove them. Core only shares the subpaths of a package that your code imports.                                        |
| `reactFrameworkPlugin()`, `needsCommonJsPlugin`                                           | Remove them, they had no effect.                                                                                       |
| Option `projectName`                                                                      | Set `name` in the federation config.                                                                                   |
| Option `packageJson`                                                                      | Name the file in the federation config: `fromPackageJson('package.json')`.                                             |
| Option `cacheExternalArtifacts: false`                                                    | Delete the cache folder to rebuild the shared packages.                                                                |
| A tsconfig above the workspace root, or only next to the source files                     | Pass it as `tsConfig`; esbuild no longer looks for one per file.                                                       |
| `externals: ['react']` also covering a `require('react/jsx-runtime')`                     | List the subpath too: `externals: ['react', 'react/jsx-runtime']`. The build warns about a missing one.                |
| `createEsBuildAdapter(config)`                                                            | `createEsBuildAdapter(config, { workspaceRoot, dev, tsConfig })`, with the same values that core and its analyzer get. |

Use orchestrator 5 in the host (`npm i @softarc/native-federation-orchestrator@5.0.0-next.4`; a plain install still gives v4), and update hosts before remotes: orchestrator 4 does not support v5 remotes. A v5 host loads v4 remotes with the converter:

```js
import { initFederation } from '@softarc/native-federation-orchestrator';
import { convertV4RemoteEntry } from '@softarc/native-federation-orchestrator/v4';

await initFederation(manifest, { convertLegacyRemoteEntryFn: convertV4RemoteEntry });
```

If a v4 remote shares more subpaths of a package than the v5 host does (`includeSecondaries: { keepAll: true }`), it loads its own copy. To keep one copy of React, let the host share them too:

```js
shared: fromPackageJson('package.json', { singleton: true, strictVersion: true }).patch(
  ['react', 'react-dom'],
  { secondaries: { prune: false, exclude: ['server*', 'static*', 'test-utils'] } }
),
```

## Documentation

- [Builder](https://native-federation.com/docs/v4/adapters/esbuild/builder/) — `runEsBuildBuilder`, every `EsBuildBuilderOptions` field and the lower-level `createEsBuildAdapter`
- [Adapter configuration](https://native-federation.com/docs/v4/adapters/esbuild/configuration/) — esbuild `plugins`, `frameworks` presets, `fileReplacements` and `loader`
- [React & CommonJS interop](https://native-federation.com/docs/v4/adapters/esbuild/react-interop/) — the CJS plugin and the Shadow-DOM custom-element pattern
- [Core configuration](https://native-federation.com/docs/v4/core/configuration/) and [sharing dependencies](https://native-federation.com/docs/v4/core/sharing/)
- [Mental model](https://native-federation.com/docs/v4/mental-model/)
- [FAQ](https://native-federation.com/docs/v4/faq/)

Using an AI coding assistant? Point it at [`llms.txt`](https://native-federation.com/llms.txt).

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](https://github.com/native-federation/esbuild-adapter/blob/main/CONTRIBUTING.md).

## Credits

Big thanks to [Zack Jackson](https://twitter.com/ScriptedAlchemy) for originally coming up with Module Federation and its mental model, and to [Florian Rappl](https://twitter.com/FlorianRappl) and the [Angular Architects team](https://www.angulararchitects.io/en/) for their feedback and contributions. Find the current team behind native-federation on our [documentation website](https://native-federation.com/team/).

## License

[MIT](https://github.com/native-federation/esbuild-adapter/blob/main/LICENSE.md)
