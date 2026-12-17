# The package is named @deepagents/eve while migrating and becomes @deepagents/agent when the old engine is deleted

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved). Records the owner's decision 2 of 2026-12-16.

Update 2026-12-17 (owner ruling): the rename does not happen. The old engine is not deleted and keeps the name `@deepagents/agent`; this package keeps the name `@deepagents/eve`. Both engines stay, and Meddit stays on the old one. The decision and consequences below describe the plan as accepted on 2026-12-16.

## Context

While both engines exist, they need two names: `@deepagents/agent` is the old engine and has consumers on npm (Meddit on 7.110.1, dynamic-subagents, the demos). When the old engine is deleted (plan step 10), one of two things happens to the name `@deepagents/agent`: it is retired, or it points at the eve host.

The memory "@deepagents/agent IS Zukhruf" names `@deepagents/agent` as the engine consumers build on. AGENTS.md rules out aliases, deprecations and migration paths ("No backward compatibility").

## Decision

- `@deepagents/eve` is a working name, for the length of the migration only.
- At step 10, in the commit that deletes the old engine's package, this package is renamed to `@deepagents/agent`: its folder, its `package.json` name, its project name and every import of it in the repo. Its subpaths keep their names (`@deepagents/agent/world`, `/channel`, …).
- No alias, no re-export and no deprecated `@deepagents/eve` release after the rename. The last `@deepagents/eve` version on npm stays as it is.
- Consumers keep the name `@deepagents/agent`; what they import from it changes, as every move of this plan changes it.

## Enforcement

The rename is one commit, proven by the step 10 check: `nx run-many -t lint build typecheck` over every project, and a grep that finds 0 imports of `@deepagents/eve`.

## Alternatives

- Retire `@deepagents/agent` and keep `@deepagents/eve`: every consumer changes its package name as well as its imports, and the name ties the package to a vendor product it may outlive. Not chosen by the owner.
- Name the package `@deepagents/agent` from the start and move the old engine to another name: renames a package with live consumers mid-migration, twice the churn for them.

## Consequences

- The README, CONTEXT.md and these ADRs say `@deepagents/eve` until step 10, and are rewritten in the rename commit.
- A consumer that moved at step 7-9 changes its import specifier once more at step 10, from `@deepagents/eve/*` to `@deepagents/agent/*`. That is a search and replace, the cost the owner accepted.
- The fixed release group carries the version of `@deepagents/agent` forward; a semver break is described in plain words, never with `!` or a `BREAKING CHANGE` footer.
