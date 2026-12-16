# Moving the engine onto self-hosted eve

**Research date:** 2026-12-16 · **Tracking:** backlog #8794 · **Builds on:** [eve-backbone-2026-12](../eve-backbone-2026-12/README.md) (the probe) and #8732 (the split into `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`).

## Conclusion

A new engine-side package, `@deepagents/eve` (tag `scope:engine`), holds every adapter between self-hosted eve and the gap packages: the Workflow world on the host `pg.Pool`, a sandbox provider over `@deepagents/sandbox`, the cursor mirror that feeds `@deepagents/sessions`, the regenerate compaction strategy, the channel that serves today's HTTP contract, and a `TeamControl` for eve. `@deepagents/providers` needs no adapter. The move ships in ten steps: the adapters first with no consumer, then the demos, devtool and the off-repo consumers one at a time, Meddit last on the owner's go, and the old engine deleted last of all. Both engines work until the last consumer moves (strangler fig).

The full plan, with the adapter APIs on paper, the step table, the operational rules and where each is enforced, the team options and the open risks, is [migration-plan.md](./migration-plan.md). It was written by a research subagent and copied here unchanged on 2026-12-16; its absolute paths name the machine that wrote it.

## Owner decisions

Recorded in backlog #8794 as they are made.
