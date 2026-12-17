# eve host: glossary

> Ruled (#8794, step 0, 2026-12-16): the owner accepted all ten ADRs. Steps 1 and 2 built `/world` and `/sandbox`, and step 3 built `/mirror`, step 4b-a its session operations, step 4b-b `/regenerate`, steps 4b-c, 4b-d and 4b-c3 `/channel`, step 5 `/team`, step 6b `/instructions` and step 6 `/uploads` (#8799); `/schedules` is still on paper.

- **eve**: Vercel's agent framework (`eve` on npm, 1.16.0). It runs sessions as durable Workflow runs, on a world we host. The owner ruled on 2026-12-06 that eve is the backbone and we fill its gaps (#7360).
- **Old engine**: `@deepagents/agent` today: the pg-boss turn queue, the executor, approvals, streams, idle stop, storage bundles, the HTTP plugin and the plugins. Step 10 of the plan deletes it.
- **eve host**: this package, `@deepagents/eve`. It holds every adapter between eve and the gap packages. It takes the name `@deepagents/agent` when the old engine is deleted (ADR 0002).
- **Gap packages**: `@deepagents/sessions`, `@deepagents/team` and `@deepagents/providers`, tagged `scope:gap`. What we keep on any engine. They never import this package or eve (sessions ADR 0001).
- **Adapter**: one subpath of this package that plugs a gap package or `@deepagents/sandbox` into one eve seam: a world, a sandbox provider, a compaction strategy, a channel, a schedule provider or a dynamic.
- **World**: the Workflow SDK backend that stores eve's runs and queues their work. Ours is `@workflow/world-postgres` on the host's `pg.Pool`.
- **Deployment id**: `WORKFLOW_POSTGRES_DEPLOYMENT_ID`, unique per build. It pins each run to the build that started it, so an old build drains its own runs while a new build takes new sessions (deployment routing).
- **Connection budget**: the Postgres connections one process holds: the pool's `max` plus the world's dedicated `LISTEN` clients (2, measured).
- **Session**: one eve session: a durable run with an id (`wrun_…`), a stream and a sandbox. A conversation of ours is backed by one root session at a time.
- **Address**: a channel-local key that eve maps to the session that currently owns it (`from(address)` in a channel route). Our channel's address is a conversation.
- **Stream line**: one immutable, positioned line of a session's event stream: `{ at, facts }` or a progress record. `(sessionId, line, index)` is the key eve documents for ingesting a stream without duplicates.
- **Mirror**: the worker that follows every registered session's stream from a stored cursor and copies each line once into our tables, in one transaction per line (a Kafka consumer committing offsets).
- **Registry**: the mirror's table of sessions (`eve_mirror_sessions`): the eve session, its chat, owner, tree and parent, the cursor (`next_line`), the decided status, the ended flag and the leader's epoch. eve has no session list; this is the only one. The title, preview and archive mark live on sessions' `AgentThread` in the chat store, and a delete is a sessions tombstone (ADR 0006).
- **Retention**: how long the world keeps a finished run's data. Per agent, `experimental.workflow.retention` is `0` or `"default"`. The world's default is forever while `WORKFLOW_POSTGRES_DATA_RETENTION_DAYS` and `WORKFLOW_POSTGRES_METADATA_RETENTION_DAYS` are unset (owner decision 3).
- **Regenerate mark**: a row that names a session's superseded turn. Each model call of that session drops the turn's exchange while it is still in the history; the strategy never takes the mark and the mirror never deletes it, so a retried or repeated call changes nothing; one row per session, upserted; `regenerate` writes it, then supersedes the turn in the mirror and sends its message again; the mirror hides the exchange when it commits the session's next completed compaction, so a compaction that fails hides nothing (ADRs 0006, 0007).
- **Message-id map**: the mirror's row per person's message the channel sent: the client's message id, a digest of its parts, eve's delivery id and, once consumed, eve's turn id. A resend of the id answers with that turn; other content under the id is refused (ADR 0008).
- **Channel**: an eve `defineChannel` with HTTP routes. Ours serves today's `@deepagents/agent/http` paths, JSON and AI SDK UI-message SSE.
- **Team emulation**: option B of the plan: Codex's queue-only team on eve primitives. A spawned agent is a detached root session; its final answer reaches the parent through our inbox at the parent's next turn, and an idle parent is not woken.
- **Lineage**: what ties a spawned session to its parent: its row in the mirror's registry (tree and parent) and its path in `eve_mirror_team_children`. `mirror.registerChild` writes both after eve creates the child's session and before its first send.
- **Schedule provider**: eve's `ScheduleProvider`: storage, timing and delivery of dynamic schedules. Ours keeps them in Postgres and fires them from any replica.
- **Authored schedule**: a file under `agent/schedules/`. eve runs them on whichever processes do not set `EVE_SCHEDULES_DISABLED=1`.
- **Strangler fig**: the new engine grows beside the old; consumers move one at a time; the old is deleted last.
