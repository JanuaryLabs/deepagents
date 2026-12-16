# Team: glossary

> Design ruled on 2026-12-16 (#8732). The code still lives in `@deepagents/agent` (`packages/agent/src`) until the move lands. Session words (conversation, agent thread, agent path) are in `@deepagents/sessions`' CONTEXT.md.

- **Team** (`Team`): the Codex multi-agent tools one agent gets, composed from capabilities, with a concurrency limit (`maxConcurrentThreads`, default 4). `Team.codex()` gives every capability in Codex order.
- **Capability** (`Spawning`, `DirectMessaging`, `Supervision`, `Waiting`): one group of team tools with its guidance text. Spawning gives `spawn_agent`; direct messaging `send_message` and `followup_task`; supervision `list_agents` and `interrupt_agent`; waiting `wait_agent`.
- **Tool exposure** (`ToolExposure`: `DirectTools`, `CodeModeTools`): how the team's tools reach the model: as direct tools, or inside AI SDK code mode. `ToolNamespace` prefixes their names.
- **Team control** (`TeamControl`): the six verbs the team tools call: spawn, send a message, follow up with a task, list agents, interrupt an agent, wait for the mailbox. The engine implements it (`AgentControlPlane` today); eve's tasks or a Codex emulation can implement it later (team ADR 0002).
- **Actor** (`AgentActor`): who calls a verb: the calling agent's turn, thread and declaration, as the team sees them.
- **Mailbox** (`MailboxStore`): the durable queue of inter-agent communications per conversation, with Postgres and SQLite stores.
- **Inter-agent communication** (`InterAgentCommunication`): one message between agents, of a type (`InterAgentCommunicationTypes`: a message, a new task or a final answer) and a delivery mode (`MessageDeliveryModes`: queue only, or trigger a turn).
- **History fork** (`AgentHistoryForker`, `ForkTurns`): copies a parent's turns into a spawned child's chat, `none` or `all` (Codex `fork_turns`).
- **Listed agent** (`ListedAgent`, `ListedAgentStatus`): one row of `list_agents`' output, in Codex's wire shape.
- **Wait bounds** (`WaitBounds`): the minimum, default and maximum timeout `wait_agent` accepts.
