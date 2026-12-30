# Native Federation esbuild adapter - AI Assistant Guide

## Project Overview

`@softarc/native-federation-esbuild` is the esbuild build adapter for
[Native Federation](https://github.com/native-federation/native-federation-core). Core
(`@softarc/native-federation`) owns the federation logic — config normalization, externals,
`remoteEntry.json`, output names, caching — and delegates the actual bundling to an `NFBuildAdapter`. This
package implements that adapter on top of esbuild and ships a small builder (`runEsBuildBuilder`)
that wires it into core's build / watch loop.

## Repository Structure

A **single-package repository**, published from the root.

```
/
├── package.json          → @softarc/native-federation-esbuild (exports → ./dist/*)
├── esbuild.config.mjs    → raw esbuild build (1:1 transpile, bundle: false)
├── tsconfig.json         → base compiler options
├── tsconfig.build.json   → emitDeclarationOnly → dist
├── tsconfig.spec.json    → test typings
├── eslint.config.mts
├── knip.json
├── vite.config.ts        → vitest config
├── src/                  → library source
└── dist/                 → build output (gitignored)
```

### Scripts

- `pnpm build` → `node esbuild.config.mjs` (transpiles every `src/**/*.ts` to a mirrored
  `dist/**/*.js`) then `tsc -p tsconfig.build.json` (emits the matching `.d.ts` files).
- `pnpm typecheck` → type-checks the sources and the specs.
- `pnpm lint` → `eslint src`.
- `pnpm knip` → unused files, exports and dependencies.
- `pnpm test` → `vitest`.

### Package exports

- `.` - `createEsBuildAdapter`, `runEsBuildBuilder`, `normalizeBuilderOptions`
- `./domain` - contracts (`EsBuildAdapterConfig`, `EsBuildBuilderOptions`, `NfFrameworkPlugin`, ...)

**Important files**:

- `src/lib/core/esbuild-adapter.ts` - the `NFBuildAdapter`: one esbuild context per bundle name
- `src/lib/core/builder.ts` - `runEsBuildBuilder`: build, then optionally watch and rebuild
- `src/lib/esbuild/build-options.ts` - esbuild options for source code and for shared npm packages
- `src/lib/esbuild/resolve-config.ts` - merges framework presets with the user config
- `src/lib/esbuild/shared-cache-key.ts` - keys the shared-package cache on those options
- `src/lib/esbuild/bare-imports-plugin.ts` - leaves shared names bare, instead of esbuild's `external`
- `src/lib/esbuild/bundle-result.ts` - tells core what each output is and which files were read
- `src/lib/core/contract.spec.ts` - builds through core, runs the output and compares rebuilds with
  fresh builds; run it first after a core update

`core/` drives the build and implements core's adapter contract, `esbuild/` translates config into
esbuild options and plugins, and `utils/` holds bundler-independent helpers.

## Conventions

- ESM only; **always use `.js` extensions** in relative imports.
- Contracts live in `src/lib/domain/*.contract.ts` and are re-exported from `src/domain.ts`.
- Specs live next to the source as `*.spec.ts`.
- Comments are fine but be very conservative. Only comment what's really important (the why).
- Conventional commits (`feat:`, `fix:`, `chore:`, `docs:`); keep PRs focused.

## Version Management

A tag sets the version: pushing `v5.0.0-next.1` makes CI build, check and stage that version on npm,
where a maintainer approves it. Tags with a `-` get the dist-tag `next`. The version in `package.json`
is not kept up to date. v5 is developed on `v5-release`, 4.x on `main`.
