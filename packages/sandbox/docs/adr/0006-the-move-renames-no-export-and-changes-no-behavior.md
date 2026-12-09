# The move renames no export and changes no behavior

Status: ruled by Ezz on 2026-12-10 in the #7361 kickoff brief (renames and behavior changes stop the work) and shown in the paper review.

## Context

28 open backlog items describe sandbox behavior to change. Several names would read better under a new package (for example `useSandbox`, which creates a Docker sandbox). Doing any of that in the move makes the diff impossible to review as a move, and a broken test could come from either.

## Decision

- Every export keeps its name, signature and behavior. Only the module it is imported from changes (ADR 0002).
- `session.ts` and `container-session.ts` stay internal, as today.
- Doc comments that show `import … from '@deepagents/context'` are updated to the new paths.
- No re-export stays in `@deepagents/context`. Every importer in this repo switches in the same commit (AGENTS.md: no backward compatibility).
- Renames and behavior fixes wait for their own items. The 28 open items keep their numbers, and the paths they name are updated after the move.

## Consequences

- The sandbox tests move with the code and pass unchanged, apart from their import lines.
- Tests that drive context's `agent()` with a sandbox (for example `agent-experimental-sandbox.integration.test.ts`) stay in context and import the sandbox package.
