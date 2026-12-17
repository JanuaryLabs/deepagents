# The eve host is a new engine package that depends on the gap packages and never on the old engine

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-17 (#8799 step 4b-a): the delete saga's strike-2 item is #8856, and it waits for the old engine's deletion at step 10, not for a third consumer: the source copy is deleted with the engine, so no third copy comes.

Update 2026-12-17 (owner ruling): the old engine is not deleted. Step 10 is dropped, so `@deepagents/agent` stays beside this package with its name, Meddit stays on it, and the `engine:legacy` tag and its constraints stay. The rule that neither package imports the other still holds. The delete saga stays at strike 2 with both copies; #8856 no longer waits for a deletion.

## Context

The owner ruled on 2026-12-06 that eve is the backbone and we fill its gaps (#7360), and on 2026-12-16 that two engines exist only while migrating, with Meddit moving last (#8732, #8772). The split of #8732 left the old engine in `@deepagents/agent` (`scope:engine`) and the gap layer in `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers` (`scope:gap`), with a lint constraint that a gap project depends on no engine project (`eslint.config.mjs:96-97`, sessions ADR 0001).

Something must hold the code between eve and the gap packages: the world on our Postgres, a sandbox provider, the mirror, the regenerate strategy, the channel, the team emulation and the schedule provider. About 13 consumers need the world and the channel (plan §1), so the code is shared, past strike 3 by places.

## Decision

A new package, `@deepagents/eve`, tagged `scope:engine`, holds every adapter, each on its own subpath: `/world`, `/sandbox`, `/mirror`, `/regenerate`, `/channel`, `/team`, `/schedules`, `/instructions`.

The dependencies point one way, toward the stable packages:

```
@deepagents/eve ──> @deepagents/team ──> @deepagents/sessions ──> @deepagents/context ──> @deepagents/sandbox
       ├─> eve, @workflow/world-postgres, pg, @zukhruf/mutex
       └─x @deepagents/agent (and @deepagents/agent ─x─> @deepagents/eve)
```

- No gap package imports `@deepagents/eve`, `eve` or `@workflow/*`. A gap package that needs something from eve has found a gap in the adapter, not in itself.
- `@deepagents/eve` and `@deepagents/agent` never import each other, in source or tests, so step 10 deletes one package and touches nothing in the other.
- A piece of knowledge that both engines need (the session wire contract: route schemas and the error-to-status map) moves into a gap package before the second engine uses it (plan step 4a), not into a shared engine module. The delete saga is written a second time for eve, recorded as strike 2 in a ledger with a backlog item `--until "a third consumer"`; it never reaches strike 3, because step 10 deletes the first copy.

## Enforcement

In step 1's code commit, not this paper:

- `bannedExternalImports: ['eve', 'eve/*', '@workflow/*']` on the `scope:gap` constraint, since `moduleBoundaries` tags cover only nx projects and cannot stop an npm import.
- A second tag on each engine, `engine:eve` on this package and `engine:legacy` on `@deepagents/agent`, with two constraints: `engine:eve` does not depend on `engine:legacy`, and the reverse. The existing constraint cannot see this, since both are `scope:engine`.

## Alternatives

- A subpath of `@deepagents/agent` (`@deepagents/agent/eve`): every consumer would install pg-boss and eve together, the two engines could import each other with no lint able to tell, and step 10 would delete folders instead of a package. Rejected in the plan (2026-12-16).
- One package per adapter (`@deepagents/eve-world`, `-mirror`, …): the channel needs the mirror and the marks, the team needs the mirror; they release together and change together for one reason, the eve version (ADR 0003). One package with subpaths.
- Adapters inside the gap packages (a `sessions/eve` subpath): breaks the gap layer's rule that it runs on any engine, and the lint rule above.
- A permanent engine interface that both engines implement: ruled out by the owner on 2026-12-16; one implementer remains after step 10 (sessions ADR 0005).

## Consequences

- A host moving to eve swaps `@deepagents/agent` imports for `@deepagents/eve` imports and keeps every gap-package import.
- The eve version lives in one package.json in the repo.
- At step 10 this package takes the name `@deepagents/agent` (ADR 0002), and the `engine:legacy` tag and its constraints are deleted with the old engine.
