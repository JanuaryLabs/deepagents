# The move renames no export and keeps no re-export in @deepagents/agent

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). Spans `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`.

## Context

Several moved names would read better in their new package (`AgentThread` in a sessions package, `AgentActor` in a team package). Doing any rename in the move makes the diff impossible to review as a move, and a broken test could come from either. The sandbox move ruled the same (sandbox ADR 0006, 2026-12-10).

AGENTS.md: no backward compatibility. No aliases, deprecations or re-exports, for published packages too.

## Decision

- Every export keeps its name, signature and behavior. Only the package it is imported from changes.
- The exceptions are the cuts of ADR 0001, each a type or a module boundary and none a public name: `SessionSource` (private today) changes shape (cut 7); `AgentToolContext.controlPlane` is typed by `TeamControl` and `AgentActor` narrows (cut 1, team ADR 0002); `projector.ts`, `approval-controller.ts` and `mailbox/types.ts` split by file.
- `@deepagents/agent` keeps no re-export of a moved name, on its root or on a subpath. `@deepagents/agent/providers/claude` and `/providers/codex` are removed from its `exports`; `@deepagents/providers/claude` and `/codex` replace them.
- Every importer in this repo (the engine, demos, `apps/docs`, `packages/devtool`, the react and eslint-rules tests) switches in the move commit. Doc comments and docs pages that show `import … from '@deepagents/agent'` for a moved name are updated in the same commit.
- Renames and behavior fixes wait for their own items.

## Consequences

- The moved tests pass unchanged apart from their import lines.
- Consumer repos break on upgrade and move by the before/after maps in each README. Meddit pins exact versions and takes one bump at the end.
