# Schedules are dynamic schedules on a Postgres provider, and no replica runs authored schedules

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved).

Update 2026-12-17 (#8799 step 6a): eve 1.16.0's real contract differs from the paper in four ways.

- **Delivery needs a target from an operation.** A custom provider runs an occurrence only through `context.target.deliver`, which eve builds inside a management operation (`schedules/runtime/collection-client.js`, `createScheduleProviderContext`). eve calls no provider method at boot, and its only out-of-request entry, the `/.well-known/eve/v1/schedules/consumer` route, serves `providerKind: 'vercel'` alone (`internal/nitro/routes/schedule-collection-consumer.js`). So "fires from any replica" holds for every replica that has served one operation (`create`, `list`, `get`, …) of the collection since it started; a replica that has served none claims nothing, and an occurrence waits, not lost, until one has. With every replica restarted and no operation since, nothing fires. The fix is eve's: a delivery entry for self-hosted providers at boot (Open).
- **What fires them (Open C2): our own lease table.** `postgresScheduleProvider({ pool })` keeps `eve_schedules`, `eve_schedule_occurrences` and `eve_schedule_operations` in `public` (`scheduleDeclaration()`, applied by the host; the provider checks it and runs no DDL). Each process's clock, started by its first operation, makes each due occurrence once (the schedule row locked `FOR UPDATE SKIP LOCKED` while its next firing moves on; a missed run collapses into one catch-up, as `plugins/schedules` does), then claims occurrences of the collections it holds a target for with a 15 s lease that a running delivery renews. A SIGKILLed holder's lease lapses, and another replica delivers the occurrence again with the same `executionId` (`<scheduleId>@<scheduledAt>`, or `manual_<hash of operationId>` for `invoke`), so eve's occurrence-keyed send reaches the session the first attempt started. Graphile Worker does not fit: it releases a dead worker's lock only after a fixed 4 hours, and a worker's task list is fixed at start, while a target arrives later. A Workflow run per schedule still needs the in-process target.
- **R9 answered: yes.** `EVE_SCHEDULES_DISABLED` gates only authored schedule tasks (`internal/nitro/routes/schedule-task.js`); eve runs no clock for a custom provider, so dynamic schedules keep firing with it set on every replica. Every replica sets it.
- **The lint rule cannot refuse the folder.** `defineDynamicSchedules` definitions must be exported from `agent/schedules/` too (`schedules/client.js`), so the rule refuses `defineSchedule` (an authored schedule), not files under `agent/schedules/`. No such rule exists yet.

eve reports `occurrence.failed` only from its Vercel consumer; with this provider an occurrence that runs out of its ten attempts emits a `ScheduleDeliveryWarning` and is dropped. The provider retries every failure alike: eve's permanent-failure class (`PermanentScheduleMessageError`) is internal, so a permanent failure is not told apart.

Update 2026-12-17 (owner ruling, #8799 step 6a): eve 1.16.0 gives a custom schedule provider its delivery target only inside a schedule management operation (no boot-time entry; its consumer route serves Vercel only), so a replica fires schedules only after such an operation ran on it, and after a full restart occurrences wait until the next one. The owner accepted this gap (option A) instead of a scheduler of our own, and chose not to report it upstream.

Update 2026-12-17 (owner ruling, #8799 C1): existing-conversation schedule targets are dropped. On eve every occurrence starts its own new session through our channel: eve 1.16.0 wraps the schedule run's runtime so it can only start fresh sessions (`node_modules/eve/dist/src/channel/schedule.js`; `providers-retries-delivery.mdx:53`). Still open: `deepagentsChannel` has no `receive` hook yet (`src/channel/deepagents-channel.ts:271`), so no schedule can target our channel; a follow-up adds it.

Update 2026-12-17 (#8978): `deepagentsChannel` has its `receive` hook, so a schedule's `run` reaches our channel with `to(deepagents, {}).send(message)`. The new chat belongs to the send's `auth.principalId`, which eve sets to the schedule's revalidated creator, never to anything in the target. Its chat id is the v5 UUID of that principal and the send's `idempotencyKey`, which eve derives from the occurrence, so a redelivered occurrence reaches the chat its first delivery started. The hook sends first and registers the chat in the mirror after, the reverse of ADR 0006's create, register, send: on the schedule path eve gives `create()` a random continuation token, so a retry that created first would start a second session, while a send with the occurrence's key reaches the first one. `register` follows the session from line 0, so the scheduled message and its answer are projected all the same; the chat is not in `/history` until it is registered. The receive context has no `describe()`, so the hook names the agent from the client's `GET /eve/v1/info` (`agent.name`), which a probe showed equal to `describe().name`. `test/schedules.integration.test.ts` pins it: an invoked occurrence whose first attempt fails after its send is delivered twice and leaves one chat in its creator's `/history`, with the scheduled message and an answer.

Update 2026-12-17 (owner ruling): the old engine is not deleted. Two queues stay side by side for good: pg-boss under the old engine, eve's schedules here.

Update 2026-12-25 (#8989): a chat the channel refuses leaves no session open, except in the window below, and its occurrence is not retried. Where it differs from the updates above:

- Before, the hook sent and only then registered, and every failure was retried. Once the owner had deleted the chat of an occurrence, eve ran the occurrence's key again in a new session, since the first one had ended; the registration refused it, and nothing ended that session. The provider went on to retry the refusal, up to its ten attempts.
- The hook asks the mirror first (`refuseDeleted`): for a deleted chat it sends nothing.
- When the registration after the send is refused for good (the chat was deleted meanwhile, the registry holds the chat for another eve session, or the agent's retention is not `"default"`), the hook ends the session it reached, through the operator's client: eve's schedule path allows only a send, and the receive context reaches no session by its id. Any other failure passes through, and the retry reaches the same session by its key and registers it.
- One window stays open: the send starts a session, the process dies or a call fails before that session is registered or ended, and the owner deletes the chat after the hook's check and before the next attempt; the end itself is tried once. The next attempt is refused before its send, so nothing here ends that session. For the other two refusals the next attempt reaches the session by its key and ends it, unless the chat is deleted first or that was the last attempt. A first message or upload has the same window (ADR 0008).
- A sender that owns no chat is refused before anything is sent: no `auth`, or eve's app identity (`principalType: 'runtime'`), which eve gives an authored schedule to send as and which got a chat under `eve:app` before.
- Each of these is a `ReceiveRefusedError`, and `postgresScheduleProvider` drops the occurrence at once, with the same `ScheduleDeliveryWarning`. So the provider no longer retries every failure alike, but eve's own `PermanentScheduleMessageError` is still internal and is still retried. The provider knows the error with `instanceof`, which the package's `ErrorScope` (`@zukhruf/errors`) makes hold although each entry of the package bundles its own copy of the class.
- An occurrence is dropped as a whole: when its `run` sends to several channels and lets the refusal through, no other send of that run is tried again.

`test/schedules.integration.test.ts` pins the refusals of a deleted chat, of a chat registered for an ended session, of a sender that owns no chat and of the retention, and that an occurrence whose process died between the send and the registration is delivered again into the same session, as one chat.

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
