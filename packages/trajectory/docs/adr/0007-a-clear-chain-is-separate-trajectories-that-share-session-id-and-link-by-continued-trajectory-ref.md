# A /clear chain is separate trajectories that share session_id and link by continued_trajectory_ref

Status: ruled by Ezz on 2026-11-27 (deepagents #6107). Amended the same day: `chain()` returns `{ sessions, missing }`, where `missing` names each id the chain points to whose transcript is gone. agent-plugin housekeeping's close-check reports those ids, so dropping them would lose a line it prints. The chain follows every `claude_code_session` that a `derived-from` names, with any `via`, and skips ids already in the chain, so a `resume` entry that names its own session ends the walk, as `lib/session.mjs` does. Amended on 2026-11-27 while building: a session read alone (from `fromTranscriptPath` or `session(id)`) has its own id as `session_id` and no `continued_trajectory_ref`, because a hook cannot afford to walk back through older transcripts. Only the sessions that `chain()` returns carry `runId` (the first id) and `continuedBy` (the next transcript), which `read()` writes into the trajectory.

Amended on 2026-12-18 (#9279, approved by Ezz): the session no longer carries its placement. `ClaudeCodeSession` is a value object built with `new ClaudeCodeSession(transcriptPath)`, with no `runId` or `continuedBy`. `chain()` returns `{ segments, missing }`, where each segment is `{ session, run }` and `run` is `{ id, continuedBy? }`: the first segment's id, and the next transcript's path, absent on the last segment. A reader passes the run to `read(session, { run })`, which writes `run.id` as `session_id` and `run.continuedBy` as `continued_trajectory_ref`. A read without `run` still gives the session's own id, so the ATIF output is the same as before. `run` is a `ReadOptions` field, so the Codex adapter takes it for the root thread too.

## Context

A `/clear` gives the context a new session id and a new transcript. The new transcript names the old one in `{"type":"derived-from","sessions":[{"id":"<old>","via":"clear"}]}`, and subagents started before the clear keep the old id. agent-plugin housekeeping counts the session as the whole chain (its RULINGS:127).

ATIF v1.8 says `session_id` is run-scoped, so trajectories of one logical run MAY share it, and `continued_trajectory_ref` points from a trajectory to its continuation.

## Considered options

- **Merge the chain into one trajectory.** Rejected: step ids restart per document, and a hook reads only its own segment.
- **Keep each segment separate and leave the linking to callers.** Rejected: that is today's copied knowledge.
- **`store.chain(session)` returns the segments oldest first. Reading them sets one `session_id` (the first segment's id) on all of them and each segment's `continued_trajectory_ref` to the next transcript's path.** This option was selected.

## Consequences

- A reader of one segment sees `extra.claude_code.derived_from`.
- A reader of the whole session uses `chain()`.
