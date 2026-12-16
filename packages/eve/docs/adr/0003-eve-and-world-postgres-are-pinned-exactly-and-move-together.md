# eve and world-postgres are pinned exactly and move together

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

## Context

eve bundles its Workflow runtime and declares no dependency on `@workflow/world` (eve 1.16.0's `package.json`). The runtime accepts worlds of spec 6 to 10. `@workflow/world-postgres` 5.6.3 depends on `@workflow/world` 5.4.5, the version eve bundles; 5.7.0 and 5.8.0 depend on 5.5.x and declare spec 11, which eve 1.16.0 refuses at start: `This Workflow runtime supports Worlds with spec version 6 through 10, but the configured World declares spec version 11` (probe-setup, Refusal 3). eve's own docs tell self-hosters to `add --save-exact @workflow/world-postgres@5.6.3` and to "upgrade the package when you upgrade eve" (`guides/deployment/workflow-worlds.md:39-42`).

Two eve APIs this package builds on carry no compatibility promise: `experimental.compaction` (ADR 0007) and `experimental.workflow.retention` (ADR 0006). eve's dynamic schedules sit under `eve/experimental/schedules` as well as `eve/schedules`.

eve declares the peer `ai ^7.1.4`; the repo installs 7.1.0.

## Decision

- `eve` and `@workflow/world-postgres` are exact versions in this package's `dependencies`: `1.16.0` and `5.6.3` today. The newest-stable rule still applies: each bump takes the newest eve and the newest world-postgres that eve's runtime accepts.
- Both move in one commit. A bump of either alone is refused by the boot test below.
- The bump commit also runs `npx --package @workflow/world-postgres bootstrap` against the test database, since each world-postgres release can add migrations (`workflow-worlds.md:67`).
- `ai` is a peer, at eve's range. The repo bumps `ai` to latest before step 1 (plan step 0); that bump is not part of this package.

## Enforcement

Step 1's integration test boots two `eve start` processes on a Postgres test container with this package's world. eve refuses a spec mismatch at start, so a bump that breaks the coupling fails CI. The same suite runs the retention refusal (ADR 0006) and the regenerate test (ADR 0007), so a bump that changes either experimental API fails CI too (Open R3).

## Alternatives

- Caret ranges: a fresh install would take world-postgres 5.8.0 today and fail at start.
- Pin only world-postgres: eve's bundled runtime decides which spec it accepts, so an eve bump alone can break the match the other way.
- Let each host pin its own versions: the coupling is knowledge about eve, and about 13 hosts would each hold it.

## Consequences

- Each consumer gets eve and world-postgres through this package; a host never lists them.
- Deployment routing is required on every eve bump (ADR 0004): runs started by the old build keep its workers until they finish.
