# Moving the engine onto self-hosted eve

**Research date:** 2026-12-16 · **Tracking:** backlog #8794 · **Builds on:** [eve-backbone-2026-12](../eve-backbone-2026-12/README.md) (the probe) and #8732 (the split into `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`).

## Conclusion

A new engine-side package, `@deepagents/eve` (tag `scope:engine`), holds every adapter between self-hosted eve and the gap packages: the Workflow world on the host `pg.Pool`, a sandbox provider over `@deepagents/sandbox`, the cursor mirror that feeds `@deepagents/sessions`, the regenerate compaction strategy, the channel that serves today's HTTP contract, a `TeamControl` for eve, and `/schedules` and `/instructions`. Its API on paper and accepted ADRs are in [`packages/eve/`](../../../packages/eve/README.md) (accepted 2026-12-16); the build is tracked in #8799. `@deepagents/providers` needs no adapter. The move ships in ten steps: the adapters first with no consumer, then the demos, devtool and the off-repo consumers one at a time, Meddit last on the owner's go, and the old engine deleted last of all. Both engines work until the last consumer moves (strangler fig).

The full plan, with the adapter APIs on paper, the step table, the operational rules and where each is enforced, the team options and the open risks, is [migration-plan.md](./migration-plan.md). It was written by a research subagent and copied here unchanged on 2026-12-16; its absolute paths name the machine that wrote it.

## Owner decisions

All made on 2026-12-16 and recorded in backlog #8794 (R1 and R2 in #8799):

| Question                                                                                                  | Decision                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Team behavior on eve                                                                                      | Option B: the Codex emulation behind `TeamControl` (Codex-faithful, per the 2026-09-02 ruling)                                                                  |
| The npm name once the old engine is deleted                                                               | `@deepagents/agent` points at the eve host, so consumers keep the name                                                                                          |
| `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS`                                                                   | Unset: the world keeps run data forever, so the mirror survives any outage                                                                                      |
| Step 10: context `lib/stream` and `@deepagents/compaction`                                                | Kept, as retained surface (like #7363)                                                                                                                          |
| factory and finetuning                                                                                    | Skip the intermediate move; they go straight to eve at step 9 (#8774, #8775 superseded)                                                                         |
| R1: parts eve has no event for (provider `source-*` parts, UI `providerMetadata`, the output token split) | The UI stream drops them and step 4b goes ahead ([probe](./probe-r1-ui-stream.md))                                                                              |
| R2: old Meddit chats at step 9M                                                                           | No backward compatibility: no import converter and no read path for old chats; this work never edits the Meddit repository ([probe](./probe-r2-chat-import.md)) |
