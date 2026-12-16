# TeamControl, the six Codex verbs, is the team's only seam

Status: accepted by Ezz on 2026-12-16 in the paper review (#8732). The exact signature was settled by the step 4 typecheck probe (2026-12-16): a plain, non-generic `AgentActor` (README, Open).

## Context

`AgentToolContext` types its `controlPlane` as the engine's concrete class `AgentControlPlane` (`collaboration/agent-tool-context.ts:4-7`), and `actor` as the engine's `AgentActor`, whose `declaration` is the full `AgentDeclaration` and whose `turn` is the queue's `TurnRef` (`agent-control-plane.ts:54-58`). That is the one gap → engine edge the split cannot close with a move.

The team tools call exactly six methods of the control plane, once each (grep, 2026-12-16): `spawn`, `sendMessage`, `followupTask`, `listAgents`, `interruptAgent`, `waitForMailbox`. The tools read only `actor.declaration.subagents[].name` and `.description` (`spawn-agent.ts:42`); every other tool passes the actor through to the verb. The engine reads `actor.thread`, `actor.turn` and the full subagent declaration (`agent-control-plane.ts:250`).

The owner ruled on 2026-12-16 (#8732 DECIDED) that the team must be able to sit on our engine or on eve's tasks or Codex emulation, chosen at migration. A team needs spawn, message, follow-up, list, interrupt and wait with no host at all, so the seam passes the zero-consumer test. It replaces a concrete-class import; it adds no capability.

## Decision

- `@deepagents/team` declares `TeamControl`, an interface of the six verbs with today's method signatures, and `AgentToolContext = { controlPlane: TeamControl; actor: AgentActor }`.
- `AgentControlPlane` in the engine `implements TeamControl`. Its other methods (`resolve`, `enqueue`, `projectTerminal`, …) stay off the interface.
- `AgentActor` narrows to what the team owns: no `TurnRef` and no `AgentDeclaration` from the engine. How it narrows (a plain type, or a generic the engine fills) is the open question; the README names both candidates and the typecheck probe.
- No other seam: the team takes nothing else from the engine.

## Alternatives

- Keep the concrete `AgentControlPlane` type and move it to team: it pushes turns into the queue, so it is engine, and moving it drags the queue along.
- A wider engine interface for the team (enqueue, resolve, status): more than the tools call, shaped by our engine rather than the team's domain.
- Wait for eve and cut then: the team could not move until the eve adapter exists, and the split ruling says split first.

## Consequences

- One implementer today, `AgentControlPlane`. The second is eve's tasks or the Codex emulation, at migration. The seam exists now because the owner's ruling, not a second caller, requires the team to be engine-swappable; this is the one place the split does not wait for the Rule of Three, and the ruling is its reason.
- Each verb's output keeps Codex's wire shape (`ListedAgent`, `{ previous_status }`), so a second implementer emits the same model-visible results.
