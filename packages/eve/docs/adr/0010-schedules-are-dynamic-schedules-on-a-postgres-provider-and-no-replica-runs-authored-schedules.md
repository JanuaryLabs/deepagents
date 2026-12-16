# Schedules are dynamic schedules on a Postgres provider, and no replica runs authored schedules

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

## Context

eve has two kinds of schedules:

- Authored schedules, files under `agent/schedules/`. eve runs them on every process that does not set `EVE_SCHEDULES_DISABLED=1` (or `--no-schedules`), so with replicas they must run on one replica only, or they run more than once (`self-hosted-operations.md:32,39,119`). That is a deployment invariant no code can check.
- Dynamic schedules, created at runtime through `defineDynamicSchedules` on a `ScheduleProvider` (`eve/schedules`). The provider owns storage, timing and delivery; eve owns payload validation, authorization, approvals and creator revalidation. Callbacks run at least once; eve keys each send by the occurrence, the target and the message, so a retried callback reaches the session the first attempt started (`providers-retries-delivery.mdx`). "The management interface alone does not start a clock": the provider fires occurrences.

Today `plugins/schedules` fires each occurrence through pg-boss on any replica, into a new conversation or an existing one (`plugins/schedules/index.ts:35-36`). An eve dynamic schedule's `to(channel, target).send` always starts a new session, "even when the target names an existing thread".

## Decision

- `postgresScheduleProvider({ pool })` implements `ScheduleProvider` on our Postgres: every operation restricted to `context.collection` and `context.namespace`, `operationId` as an idempotency key, the stored payload and delivery target preserved, `executionId` stable across retries.
- Its occurrences fire from any replica, at least once; duplicates collapse on eve's occurrence-keyed sends plus `occurrence.executionId`. What fires them (Graphile Worker jobs on the world's database, or a Workflow run per schedule) is Open C2.
- Consumers write no authored schedules. Every replica sets `EVE_SCHEDULES_DISABLED=1` and runs the same, if Open R9 shows the variable leaves dynamic schedules firing. Then there is no one-replica invariant to check.
- Existing-conversation targets are kept only if a schedule's `run` can send into an existing session through our channel's `from(address)` (Open C1); otherwise the owner rules whether they go.

## Enforcement

Step 6: a parity test against the old plugin's test cases (`scheduled-tasks.integration.test.ts`, `schedules-http.integration.test.ts`); an occurrence fires once across two processes and a process kill. A lint rule in step 1's commit refuses files under `agent/schedules/` in a consumer that depends on this package, if R9 holds.

## Alternatives

- Authored schedules on one replica with a deploy-time count: the weakest check of the plan's §3, and a host-shaped invariant.
- Keep `plugins/schedules` on pg-boss beside eve: two queues while migrating is fine, but the plugin is deleted with the old engine, and its demos move at step 7.
- eve's Vercel schedule provider: we self-host (owner ruling).

## Consequences

- `plugins/schedules/**` and `plugins/conversation-scheduling/**` are deleted once the schedules demo and devtool have moved (plan steps 7, 8).
- devtool's schedules view reads the provider's tables.
