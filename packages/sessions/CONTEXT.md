# Sessions: glossary

> Design ruled on 2026-12-16 (#8732). The code lives in this package.

- **Engine**: what runs turns: the pg-boss turn queue, the turn executor, approval, interruption, settlement, admission, the outbox and context's stream module. `@deepagents/agent` is the engine. eve can replace it (#7360); this package outlives it.
- **Gap layer**: what we keep on any engine: sessions, the team, the providers, the chat store and the UI protocol. This package is the session part of it.
- **Conversation** (`ConversationId`): one chat of one user, `{ chatId, userId }`. Every session fact is keyed by it.
- **Agent thread** (`AgentThread`): one agent's place in a conversation tree: its path, its declaration name, its parent and its last turn. A root thread is the session a user sees; a spawned agent's thread is a child.
- **Agent path** (`AgentPath`): the slash path of a thread in its tree (`/root/researcher`), resolved relative to another thread.
- **Agent directory** (`AgentDirectory`): reads and writes threads in the chat store: load or create the root, find a thread by path, list a tree.
- **Turn id** (`AgentTurnId`): the id of one turn, a UUID v5 derived from the conversation and the request's message id, so a retried request gets the same turn. `AgentTurnId.assertOwner` throws `TurnNotFoundError` for a turn id of another conversation.
- **Tombstone** (`DeletedConversationStore`): the record that a conversation was deleted, kept so a late write of a deleted chat is refused.
- **Session read** (`SessionRead`): what a UI reads of a session, as Codex's `thread/read`: the messages a person sees, each turn with its status, the conversation status and the archive time.
- **Session preview** (`sessionPreview`): the line a session list shows for a session that has no title.
- **Session title** (`SessionTitles`): titles a root session with a model, beside the turn, until one call stores a title.
- **Model-only message**: a user message written for the model only (a reminder, an interruption notice). A session read leaves it out (`isModelOnlyMessage`).
- **Conversation status** (`ConversationStatus`): Codex's `ThreadStatus`: `idle`, `active` with its flags (`waitingOnApproval`, `waitingOnUserInput`), or `systemError`.
- **Status event** (`ConversationStatusEvent`): what the `/events` feed carries: a status change, a delete, an archive, an unarchive, a rename, or a reset. This package owns the contract; each engine owns the producer.
- **Owner event** (`OwnerEvent`, `ConversationOwnerEvent`): one frame of `GET /events` on the wire: `ready`, then a `change` of a resource the user owns. A conversation's change carries its status, its title or its lifecycle (`archived`, `unarchived`, `deleted`). A status event becomes an owner event at the route.
- **Wire contract**: what a client of the session routes sees, whatever engine answers: the request schemas (`sessionIdSchema`, `turnBodySchema`, `titleBodySchema`, `historyArchivedSchema`), the error responses (`sessionErrorResponse`), the owner events, the 202 headers (`ZUKHRUF_SESSION_ID_HEADER`, `ZUKHRUF_TURN_ID_HEADER`) and the `GET /history` item (`AgentHistoryItem`). This package owns it; each engine mounts the routes.
- **Child activity** (`ChildActivity`, `ChildProgress`): the latest receipt of a spawned agent's work, kept on the child chat's metadata so a parent's list can show it.
- **Paused head**: a conversation whose last assistant message waits on an approval or a client tool answer (`isPausedHead`).
