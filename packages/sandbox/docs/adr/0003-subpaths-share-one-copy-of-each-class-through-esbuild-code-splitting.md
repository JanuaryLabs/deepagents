# Subpaths share one copy of each class through esbuild code splitting

Status: decided by the implementer on 2026-12-10 (#7361), shown in the paper review; no caller sees it. A black-box test proves it when the package is built.

## Context

The repo builds packages with `@nx/esbuild` and `bundle: true` (nx.json:99), with no code splitting. Each entry in `additionalEntryPoints` becomes its own bundle with its own copy of every module it imports. Today `shellQuote` is defined twice: in `packages/context/dist/index.js` and in `dist/lib/sandbox/strace/index.js` (counted 2026-12-10).

With a subpath per backend (ADR 0002), the root and each backend bundle would each hold a `SandboxNotFoundError` class. The Zukhruf runtime catches `SandboxNotFoundError` to evict a dead sandbox handle (#5145). A Docker backend that throws its own copy fails that `instanceof` check.

What the leaders do: the AI SDK builds `ai` with tsdown (`@vercel/ai-tsdown-config`), and its entries (`.`, `./internal`, `./test`) share code through hashed chunks: `ai` 7.1.4 ships `dist/default-stop-condition-DDS1RihV.js` and `dist/rolldown-runtime-D7D4PA-g.js` beside `dist/index.js` (unpacked 2026-12-10). esbuild offers the same with `splitting: true`, for `format: 'esm'` with an output folder.

## Decision

`packages/sandbox` builds with `esbuildOptions.splitting: true`, so the root and every subpath import shared modules from common chunks, and each class exists once.

The build is proven by a black-box test, not by reading the output: a sandbox from `@deepagents/sandbox/docker` (and from `/virtual`), deleted under an open handle, rejects with an error that is `instanceof` the `SandboxNotFoundError` imported from `@deepagents/sandbox`.

## Alternatives

- Emit with `tsc` instead of esbuild: one file per module, so one identity per class. Rejected: no other package here builds that way, and the nx target defaults assume esbuild.
- Keep one bundle (no subpaths): rejected by ADR 0002.

## Consequences

- The build target keeps the `@nx/esbuild` default `deleteOutputPath: false`, so a local `dist` keeps old `chunk-*.js` files across rebuilds whose chunk hashes change. Nothing imports a stale chunk.
- The Release workflow builds in a fresh runner checkout, so a published tarball holds only the current chunks.
