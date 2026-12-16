# The team emulates Codex behind TeamControl and closes its races before it ships

Status: accepted by Ezz on 2026-12-16 (#8794 step 0 paper review: all ten ADRs approved). Records the owner's decision 1 of 2026-12-16: option B.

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
