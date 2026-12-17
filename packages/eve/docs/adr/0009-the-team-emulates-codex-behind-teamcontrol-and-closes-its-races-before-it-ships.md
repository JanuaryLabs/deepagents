# The team emulates Codex behind TeamControl and closes its races before it ships

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved). Records the owner's decision 1 of 2026-12-16: option B.

Update 2026-12-17 (owner ruling): the old engine is not deleted, so `control-plane/**` and `mailbox/coordinator.ts` stay.

Update 2026-12-18: "injects unread rows at the parent's next turn" (Context and Decision below) was wrong about Codex. Codex drains the mailbox into a running turn before each sampling request (`get_pending_input` in `codex-rs/core/src/session/input_queue.rs`, called at the top of the sampling loop in `session/turn.rs`, which records the drained mail in the history), and holds queue-only mail for the next turn only once the turn has emitted its answer (`defer_mailbox_delivery_to_next_turn`, called from `stream_events_utils.rs`; test `queue_only_mailbox_mail_waits_for_next_turn_after_answer_boundary` in `session/tests.rs`). The old engine did the same. A turn-keyed memo drained once per turn, so a child's `FINAL_ANSWER` that landed while its parent waited in `wait_agent` reached the parent's model a turn late (probe of #8799: `wait_agent` completed, the reply had no mail, the mailbox still held it). `teamInstructions` now keys its drain on the session's position (`position(ctx.view)` from `eve/events`), so each model call drains the queue-only mail that reached it since the last one, once. eve appends a user instruction whose content changed at the current point of the history, so the drained envelopes sit right after the latest tool result and stay in the history for the turn's later calls and later turns (probe: the next turn's prompt holds the envelope once). Mail that lands after a turn's last model call waits in the mailbox for the next turn, which matches Codex's answer boundary, and an idle agent is still never woken.

## Context

`@deepagents/team` holds the Codex collaboration tools; they call the six verbs of `TeamControl` (`packages/team/src/team-control.ts`): `spawn`, `sendMessage`, `followupTask`, `listAgents`, `interruptAgent`, `waitForMailbox`. Team ADR 0002 names `TeamControl` the team's only seam and expects a second implementer on eve.

The owner ruled on 2026-09-02, after reading the Codex source, that the team stays Codex-faithful: a child's final answer is queued, and an idle parent is not woken. On 2026-12-16 the owner chose option B of the plan: the Codex emulation behind `TeamControl`, not eve's tasks (option A, which holds the parent turn and calls the model again per batch of results).

probe-team ran the emulation (about 90 lines) on eve 1.16.0: a child is a detached root session started with `ctx.to(teamChannel, target).send` (a channel with `receive` and at least one route, or `ctx.to` cannot find it); a child `turn.settled` hook writes an inbox row; a `defineDynamic` injects unread rows at the parent's next turn; a `wait_agent` workflow tool suspends on `createHook`. The parent turn ended and was not woken (15 stream lines before the child finished, 15 after). Open in the probe:

1. The `team_child` lineage row was inserted after `ctx.to` returned, so a child that settles first is not found.
2. `wait_agent` created its hook before reading the inbox, but only `await hook.getConflict()` guarantees the hook is registered (`tools/workflows.mdx:147`), so a child that settles in between leaves the wait to its timeout.
3. Never ran on two processes.

This paper adds a third: the inbox write runs in a hook, and eve runs hooks at most once after an interruption (`guides/hooks.md:151,206`), so a crash can lose a child's final answer.

## Decision

- `eveTeamControl({ pool, mirror })` implements the six verbs with Codex's wire output. `teamChannel` is the channel children start on. `teamInstructions` is the `defineDynamic` that injects unread inbox rows at the parent's next turn and selects a child's declared profile (model, instructions, tools) by its lineage, since a detached root session does not carry a declared subagent's profile.
- Race 1 closes by order: `spawn` writes the `team_child` row, keyed by the address it chose for the child, before `ctx.to(teamChannel, { address }).send`. The child's session id is filled in when the mirror registers it.
- Race 2 closes by order: `waitForMailbox` creates the hook and awaits `hook.getConflict()` before it reads the inbox.
- Race 3 closes by moving the write: the mirror writes the inbox row when it commits the child's `turn.settled` line, exactly once by its position key (ADR 0006). The hook only resumes a waiting parent; a lost resume leaves the wait to re-read the inbox at its timeout, never to lose the answer.
- Every child is registered in the mirror, with retention `"default"` enforced (ADR 0006), so lineage, list and cancel read our tables. We own the cap and lineage; eve's 32-task cap does not apply to detached sessions.

## Enforcement

Step 5: the team integration tests (spawn, `wait_agent`, send, followup, list, interrupt, cap) on two eve processes; one red test per race (a child that settles before the lineage write would have run; a child that settles between hook creation and registration; a process killed after the child's `turn.settled` line and before the hook ran), then green. Open R7.

## Alternatives

- Option A, eve tasks: holds the parent turn open, an extra model call per batch of results, new user messages steer the open turn, cap fixed at 32. Against the 2026-09-02 ruling; the owner's fallback if B fails R7.
- Option C, eve's built-in agent and task tools with no `TeamControl`: breaks Codex parity and team ADRs 0001 and 0002.
- Keep the inbox write in the hook and retry it: eve does not run it again after an interruption, so there is nothing to retry.

## Consequences

- eve's UI shows nothing of the team; our UI reads the registry's lineage.
- `control-plane/**` and `mailbox/coordinator.ts` are deleted with the old engine.

## Update 2026-12-17 (#8799 step 5)

The owner ruled W1 for the wait. On eve, `waitForMailbox` holds a step: it LISTENs on `eve_team_mail:<schema>`, then reads the mailbox, then waits for a NOTIFY that names the recipient, or for the timeout. The reason is a probe: a `defineWorkflowTool` whose body imports `@deepagents/team` failed `eve build` with `Workflow bundle cannot import Node.js builtin "node:util" (imported by ".../packages/team/dist/index.js")`. So `TeamControl.waitForMailbox` cannot suspend on `createHook` under eve 1.16.0. The cost is one running step and one pool connection per waiting parent, for up to `WaitBounds.maxMs`. Race 2 closes by LISTEN before the read, not by `getConflict()` before the read.

As built in step 5:

- There is no `team_child` table. Lineage is the mirror's registry plus its `eve_mirror_team_children` table.
- Race 1 closes in `teamChannel`'s `receive`, not in `spawn`. It runs `create`, then `mirror.registerChild`, then `send`.
- Mail lives in `@deepagents/team`'s `PostgresMailboxStore`.
- Race 3 closes as decided. The mirror enqueues the child's `FINAL_ANSWER` through `bind(tx)` in the `turn.settled` line's transaction, with the line's position key as the message id.

`test/team.integration.test.ts` runs the verbs and the cap on two eve processes. It also holds one red-then-green test per race that has a red:

- Race 1, red: in the naive order (send, then register), the child's `list_agents` failed with `ConversationNotFoundError`. The test held the root's registry row for 8 s to stall the registration.
- Race 3, red: a `turn.settled` hook wrote the inbox 5 s late, and every eve process was SIGKILLed after the child's `turn.settled`. No answer arrived in the 30 s after the restart, because eve ran the hook no more.
- Race 2 has no deterministic red without a production seam.

R7 is green.

## Update 2026-12-17 (#8947)

Profile selection lives in `teamProfiles`, not in `teamInstructions`. eve 1.16.0's model, instructions, tools, skills and sandbox are each a definition of their own (a dynamic file each, the sandbox through its selector), so one instructions dynamic cannot choose a model or tools. `teamInstructions` stays the mail drain.

As built:

- `teamProfiles({ mirror, root, profiles })` holds the team's agent types as a name-keyed registry, checked as the old engine's `AgentDeclarationRegistry` checked its graph: names unique and trimmed, every `subagents` entry a known profile. It returns the dynamics `model`, `instructions`, `tools` and `skills`, the `environments` by profile and a `sandbox(environment)` selector.
- Each dynamic reads the session's profile from its lineage in the mirror, once per session (`ctx.memo(['team-profile', sessionId])`): a root thread gets the root profile, a child the profile its `declarationName` names, and a session the mirror does not hold the root profile. Race 1's order (register, then send) puts the row there before the child's first model call. Channel metadata is not read: it belongs to the request that triggered a resolve.
- `teamTools` takes `profiles` in place of the flat `subagents` list, and is one dynamic, because `spawn_agent`'s description lists the session's own subagents. A worker that spawns a type outside its profile's list is refused: `agent type "worker" is not a subagent of "worker"`.
- `DeepagentsSandbox.environment({ environments })` takes an environment per profile (eve allows one environment per sandbox file); the session's state keeps the profile, so `resume`, `onSessionIdle` and `onSessionEnd` reach the right one.
- A probe: with `defaultTools: false`, a dynamic tool map returning eve's built-in `bash` and `read_file` offers both, and `bash` runs. So a profile lists the built-ins it has, and one without them has none.

`test/team.integration.test.ts` runs it on two eve processes: a `worker` child answers with the worker's model, instructions and tools, not the root's; the worker's nested spawn is refused; and a file the worker writes is in the worker's Docker environment and not the root's. Red: with every session resolved to the root profile, as before #8947, both tests failed.

## Update 2026-12-17 (#9133)

The old engine set every turn's system prompt to the declaration's instructions, then `role(Team#guidance(role))` (`root` for a root thread, `subagent` for a child) and `verbatim(Team#multiAgentModeMessage)`, rendered as one by `XmlRenderer` (`packages/agent/src/runtime/agent-turn-executor.ts`). eve rendered none of it, so its agents had no Codex collaboration guidance and `multiAgentMode: 'proactive'` changed nothing.

`profiles.instructions` now renders that same list, in that order, as one system message: the guidance has the old engine's role (system) and place (after the profile's instructions), and the role comes from the lineage that picks the profile (`ctx.memo(['team-lineage', sessionId])`, now `{ profile, role }`). `teamInstructions` was not the place: it hands mail to the turn as a user message. To render the guidance, `teamProfiles` takes the `team`, and `teamTools` reads it from `profiles.team` instead of taking a second one, so the guidance always names the tools the agents are offered.

`test/team.integration.test.ts`'s profile test compares the root's and a child's system message with `XmlRenderer` over the profile prompt, `Team#guidance` of that role and the proactive mode message of the fixture's team. Red: both read only the profile prompt.
