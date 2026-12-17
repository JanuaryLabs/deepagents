# Vercel eve as the backbone, and the package split that comes first

**Research dates:** 2026-12-06 (survey of eve 1.9.0) to 2026-12-16 (live probe of eve 1.16.0)

**Tracking:** backlog #7360 (the probe, done) and #8732 (the split, in progress). The verdicts per concept live in [docs/aisdk-parity.md](../../aisdk-parity.md).

## Conclusion

Self-hosted [eve](https://www.npmjs.com/package/eve) 1.16.0 can be the backbone of the Zukhruf runtime. Its durable core passed a live probe on two processes that share a Postgres Workflow world built on a host `pg.Pool`. eve also checks session members natively. Four things stay ours, built on eve's seams:

- regenerating the last reply,
- owned history and the cross-session events feed,
- Codex's queue-only team answers,
- everything eve has no seam for at all: subscription providers, the sandbox backends, the AI SDK-shaped UI protocol.

The owner chose not to move at once. The monolith splits first along the engine / gap-layer cut, so the gap layer runs on our engine today and on eve later. Since 2026-12-17 both engines stay: eve is added beside the old engine, and Meddit stays on it. There is still no engine interface between them.

## Decisions, in order

| Date       | Decision                                                                                                                                                                                                                                            | By    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| 2026-11-26 | No Vercel Workflow; pg-boss stays. Its only reason turned out to be "no deploy on Vercel" (2026-12-06), which self-hosted eve meets.                                                                                                                | owner |
| 2026-12-06 | eve is the target backbone; deepagents builds only what eve lacks.                                                                                                                                                                                  | owner |
| 2026-12-16 | Run the live probe (#7360).                                                                                                                                                                                                                         | owner |
| 2026-12-16 | Split the monolith first; plan the split after the probe.                                                                                                                                                                                           | owner |
| 2026-12-16 | Two engines only while migrating (strangler fig, Meddit last).                                                                                                                                                                                      | owner |
| 2026-12-16 | Team behavior on eve (eve's native tasks or the Codex emulation) is decided at migration.                                                                                                                                                           | owner |
| 2026-12-16 | Package names `@deepagents/sessions`, `@deepagents/team`, `@deepagents/providers`; the split runs through subagents, step by step.                                                                                                                  | owner |
| 2026-12-16 | Plan the engine migration onto eve next (#8794).                                                                                                                                                                                                    | owner |
| 2026-12-16 | Team on eve: the Codex emulation (option B).                                                                                                                                                                                                        | owner |
| 2026-12-16 | `@deepagents/agent` keeps its name and later points at the eve host.                                                                                                                                                                                | owner |
| 2026-12-16 | World run data is kept forever (`WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` unset).                                                                                                                                                                     | owner |
| 2026-12-16 | Context `lib/stream` and `@deepagents/compaction` are kept at the final step.                                                                                                                                                                       | owner |
| 2026-12-16 | factory and finetuning go straight to eve (#8774, #8775 superseded).                                                                                                                                                                                | owner |
| 2026-12-17 | eve is added beside the old engine, which keeps working; Meddit stays on it, and nothing is deleted. Overrules "two engines only while migrating" and "`@deepagents/agent` later points at the eve host": `@deepagents/eve` keeps its name (#8799). | owner |

## Probe results (eve 1.16.0)

| Gap                | Verdict                                                                                                                                                                                                                             | Evidence                             |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Durable core       | Passes: crash resume without rerunning finished steps, approvals parked with no compute and answered via the other process, cross-process cancel in about 2 s, nothing left armed after ending a session mid-turn, idempotent sends | [probe-core.md](./probe-core.md)     |
| Session owner      | Native since eve 1.10: routes serve only members, fixed at creation; `eveChannel({ sessionAccess })` widens access per request; server APIs skip membership                                                                         | [probe-owner.md](./probe-owner.md)   |
| Regenerate         | Ours: a mark plus a custom `experimental.compaction` drops the last reply in the same session                                                                                                                                       | [probe-regen.md](./probe-regen.md)   |
| History and events | Ours: a cursor mirror misses nothing after SIGKILL; needs `experimental.workflow.retention: "default"` on every agent                                                                                                               | [probe-mirror.md](./probe-mirror.md) |
| Codex team answers | Not native; an emulation of about 90 lines works on one process                                                                                                                                                                     | [probe-team.md](./probe-team.md)     |

Setup and operating facts, such as matching `@workflow/world-postgres` to eve's workflow spec version and sizing the pools at about 22 connections per process, are in [probe-setup-and-summary.md](./probe-setup-and-summary.md).

## The split (#8732)

[package-split-plan.md](./package-split-plan.md) maps the import graph, places every file, and lists the eight cuts, the one new seam (`TeamControl`) and the order of moves. The API on paper and the ADRs for each package live in `packages/sessions`, `packages/team` and `packages/providers`.

## How these files were made

The probe files are the hand-backs of the research subagents. They were copied here from `~/.claude/scratch/` on 2026-12-16 without edits, so their absolute paths still name the probe app's working copies in a session scratchpad, which were deleted after the run; the reports' originals and the core probe's harness stay in `~/.claude/scratch/` on the machine that ran them. The probe app, databases and containers were deleted after the run.
