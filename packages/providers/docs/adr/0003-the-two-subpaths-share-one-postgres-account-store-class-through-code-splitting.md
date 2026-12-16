# The two subpaths share one PostgresAccountStore class through code splitting

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). No caller sees it.

## Context

`@deepagents/agent` builds with `@nx/esbuild`, `bundle: true` and no code splitting. Each entry of `additionalEntryPoints` is its own bundle with its own copy of every module it imports. Today the class `PostgresAccountStore` is defined twice: in `packages/agent/dist/providers/claude/index.js` and in `dist/providers/codex/index.js` (grep of the built dist, 2026-12-16). A host that shares one store between both subpaths gets two classes, and `instanceof` across them fails. No code checks `instanceof PostgresAccountStore` today.

`@deepagents/sandbox` met the same problem and builds with `esbuildOptions.splitting: true` (sandbox ADR 0003, `packages/sandbox/project.json`).

## Decision

`packages/providers` builds with `esbuildOptions.splitting: true`, as the sandbox does, so both subpaths import `PostgresAccountStore` from one shared chunk.

## Alternatives

- Keep two copies, as today: harmless until a host checks the class, and the fix costs one build option.
- A root export for the store: ADR 0001 keeps no root, and the subpaths would still bundle their own copy without splitting.

## Consequences

- The move changes the built output, not any export or behavior (sessions ADR 0002 allows it: no caller can see it). A black-box test can pin it when the package is built: a store from `/claude` is `instanceof` the class from `/codex`.
