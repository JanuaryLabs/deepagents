# Every store and adapter gives the same facts, so a consumer needs no agent name

Status: Accepted 2026-12-04 by Ezz (neveragain #7209, deepagents #7197). It amends ADR 0012 and ADR 0008.

Amended 2026-12-17 (#7526): `Facts` gains a fifth fact, `toolCalls`, each tool call of a trajectory and its subagents joined to its result, returned (text and `isError`) or unreturned. Every adapter gives it, so a host-written adapter must add it, the cost this ADR names for the other facts. What only Claude Code records about a call (its cwd, the time of the result, `toolUseResult`) stays out of the fact; a per-agent reader for it waits for a consumer that needs it.

Amended 2026-12-18 (#9076, accepted by Ezz from the paper `docs/research/trajectory-persisted-output-2026-12/README.md`): `Store` gains a second store fact beside `memoryWrites`, `persistedOutputs(listing, trajectory)`, which returns `{ outputs, diagnostics }`: the full text of each tool output that the agent saved outside its transcript (`{ trajectoryId, stepId, toolCallId, text }`), and a `missing_persisted_output` diagnostic for each saved output whose file is gone. It is a store fact for decision 3's reason: only the store knows where a session's files live. `toolCalls` keeps the preview the agent saw as `result`, and nothing new goes into `Step` or `extra`. The Claude Code store finds each file by its name in `<project>/<session-id>/tool-results/`, not by the absolute path the transcript records. The Codex store returns none: Codex cuts a long output inside the rollout and keeps no copy. A host-written `Store` must add the method.

Amended 2026-12-19 (agent-plugin #7532, approved by Ezz): a returned call of `toolCalls` gains `resultTimestamp`, the ISO time its result came back, absent when the agent's record gives none. The 2026-12-17 amendment kept the time of the result out until a consumer needed it; agent-plugin's housekeeping is that consumer, and the time is no longer Claude Code's alone, since the Codex adapter now keeps each output line's time on the result's `extra.timestamp`, and tracing tools record it for every agent (OpenTelemetry's span end time, LangSmith's run `end_time`). A consumer needs it to order the calls of one step, which share the step's `timestamp`: Claude Code writes several calls of one message as one step. A host-written adapter fills it where its agent records the time, or leaves it out.

Amended 2026-12-19 (deepagents #9077 and #9089, accepted by Ezz from the paper `docs/research/trajectory-listing-split-2026-12/README.md`): decision 3 gains a third store fact, `sessionInfo(listing)`, which returns `SessionInfo { cwd?, headless? }`: the folder the session ran in and whether no person was at the keyboard (Claude Code `entrypoint: 'sdk-cli'`, Codex `source: 'exec'`), each absent when the session's record does not say, and the file system's error when the session is gone or cannot be read. `Listing` loses `cwd` and `headless` and is the change index `{ session, id, changed }` (ADR 0008's status of the same day). It is a store fact because only the store knows where a session's record lies; a host-written store must add it, the cost this ADR names for the other store facts. The run chain stays with `ClaudeCodeStore.chain()`: a session's successor records the link, not the session.

Amended 2026-12-25 (#9674): `ToolDenial` is a union by `kind`, and `by` belongs to a refusal only. Claude Code writes a `toolDenialKind` on a call that nobody refused too: over the whole store on that day, 120 results are `interrupted` (117 say that the outcome is unknown) and 32 are `cancelled` before they ran, and the fact gave both as `by: 'permission'`. The kinds are `refused` (`by` `hook`, `permission`, `auto-mode`, `user` or `unrecorded`), `interrupted`, `cancelled`, and `unrecognized` with the agent's own word in `recorded`, for a kind the CLI adds later. The kind has one home: `ClaudeCodeToolDenial` extends the common types with what only Claude Code records of a refusal (the hook's `event`, the `classifier`'s part, the `decision`), and `denialKind` and `ClaudeCodeToolDenialKind` are gone. A hook's refusal is now also known by the opening of its text: 319 results of older builds have no `permissionDecision` and read as `permission`, and 191 have one with no `reasonCode` and kept the opening in `reason`. A refusal says only what the record proves about who refused. 274 `permission-rule` results have neither a `permissionDecision` nor a hook's opening, and read as `permission` too; they are `unrecorded`, the value for a record that does not say, as `unrecognized` is the kind for a record that says a word the package does not know. By their words, not by a field, 208 of them open like a refusal that the record proves to be a hook's, 46 like a proven permission refusal and 20 like neither; the package does not guess from words. So each refuser has its own Claude Code type with only the fields it has: all 622 other permission refusals have a `decision`, which `ClaudeCodePermissionDenial` requires; `ClaudeCodeUserDenial` keeps it optional, since 17 of 721 user refusals have one; `ClaudeCodeUnrecordedDenial` has none.

Amended 2026-12-25 (#7533): the `timestamp` of a `toolCalls` call is the time of the call's own entry, not of its step, and is absent when that entry gives none. A step has the time of its first entry, often a thinking or text block: in 50 Claude Code sessions of two days, 35,164 of 44,202 calls came later than their step (median 2.4 s), and in 888 Codex threads 2,434 of 3,183 (median 2.8 s). Each adapter keeps the time on ATIF's `ToolCall.extra`, as `claude_code.timestamp` and `codex.timestamp`.

Amended 2026-12-25 (#10681): every key the Codex adapter keeps on an `extra` is under `extra.codex`, as the table below says and as ADR 0004 names Claude Code's keys. Until then only `role`, `content_item_kinds`, `event_msg` and a call's `timestamp` were there, and the rest lay flat, so one call held `{ namespace, codex: { timestamp } }`. A count over the 3,389 readable threads of one store found 37 flat paths (one for each kind of object and key, so `reverted` counts three times), and the code writes two more keys that no thread of that store has, `orphan_tool_call_id` and `malformed_line_count`. All moved, with no copy at the old path. The keys under `extra.codex`, by the object that has the `extra`:

- **Trajectory:** `cwd`, `gitBranch`, `title`, `originator`, `source`, `forked_from_id`, `malformed_line_count`; on a subagent `agent_id`, `agent_nickname`, `agent_role`, `agent_path`, `parent_thread_id`, `spawn_depth`, `source`, `malformed_line_count`.
- **Step:** `role` and `content_item_kinds` (user and system), `origin_kind` and `is_compact_summary` (user), `event_msg` (system), `message_ids`, `phases`, `encrypted_reasoning` and `usage_only` (agent), `reverted` (any).
- **Tool call:** `timestamp`, `namespace`, `status`.
- **Observation result:** `is_error`, `duration_ms`, `timestamp`, `orphan_tool_call_id`. So `resultTimestamp` comes from `extra.codex.timestamp`, not from the `extra.timestamp` the amendment of 2026-12-19 names.
- **Subagent reference:** `agent_nickname`, `agent_role`.
- **Metrics:** `cache_creation_input_tokens`, `reasoning_output_tokens`, `total_tokens`, `response_id`.
- **Final metrics:** `total_cache_creation_tokens`; on the root also `includes_subagent_trajectories` and `total_steps_including_subagents`.

The facts did not change. The same day the Claude Code adapter's three flat keys moved too: `input_tokens`, `cache_creation_input_tokens` and `cache_read_input_tokens` of a step's `metrics` are under `extra.claude_code`, so no adapter of this package keeps a flat key on an `extra`. The rule holds for a count that both agents record as well: `cache_creation_input_tokens` is the input tokens written to the prompt cache in both, ATIF has no field for it, and Harbor's own adapters name it differently for each agent (`cache_creation_input_tokens` and `cache_write_input_tokens`, main at 40e94249). The Claude Code adapter adds it into `prompt_tokens`; the Codex adapter takes `prompt_tokens` from the rollout's `input_tokens` as it is and adds nothing, and no thread of that store has a cache write above 0 to show whether Codex counts it there. A consumer reads the common counts from ATIF's fields (`prompt_tokens`, `completion_tokens`, `cached_tokens`); a count ATIF lacks becomes agent-free only as a reader on the adapter, when a consumer needs it, never as a flat key. `input_tokens` shows why: in Claude Code it leaves out cached tokens, in a Codex rollout it includes them.

## Context

The package reads each agent into ATIF, but a consumer that wants what happened in a session still names each agent. There are two store classes with different methods (`ClaudeCodeStore.sessions()`, `CodexStore.threads()`) and different listings (`ClaudeCodeSessionInfo` has `cwd` and `entrypoint`, `CodexThread` has `source` and no `cwd`). There is also one reader for each agent and fact (`claudeCodeInterrupts`, `codexInterrupts`, `claudeCodePrompts`, `codexPrompts`, …). So `@neveragain/signals` names `claude-code` and `codex` in its public API, and a third agent would change it and break its callers. Ezz, 2026-12-04: "why you had to assume claudecode and codex. what if we add another agent later on".

The facts themselves (the user stopped the agent, a tool call was refused, the user answered a dialog, the user typed this message) are facts a transcript records, true for any use of a session: an eval, a viewer, a replay, or neveragain. Ezz ruled that a _signal_ is neveragain's concept (ADR 0012 status), not that these facts are. Reading them needs each agent's private format (`extra.claude_code.tool_denial_kind`, `extra.codex.event_msg`, `extra.origin_kind`, …), and each agent's format is this package's job.

ADR 0012 keeps two limits. A new step kind is not ATIF, and a typed object in `extra` still makes a consumer narrow by hand.

## How the leaders give one view over many sources

| Tool                    | Common contract                                                                                  | Source-specific detail                     |
| ----------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| OpenTelemetry           | semantic conventions: attributes every instrumentation fills the same way (`gen_ai.*`, `http.*`) | vendor attributes beside them              |
| This package today      | `Adapter<Session>` with `agent: string` (`adapter.ts:8-12`), and ATIF as the common trajectory   | `extra.<agent>`, and the per-agent readers |
| `@zukhruf/schema-drift` | one declaration contract                                                                         | one import path for each engine            |

Majority: one contract that every source fills, with each source's own detail kept beside it.

## Decision

1. **A common store interface.** `ClaudeCodeStore` and `CodexStore` implement it, and a consumer holds a list of stores without their agent names.

   ```ts
   export interface Store<Session> {
     readonly adapter: Adapter<Session>;
     /** Each session changed at or after `since`, newest first. */
     sessions(options: { since: Date }): AsyncIterable<Listing<Session>>;
   }

   export interface Listing<Session> {
     readonly session: Session;
     readonly id: string;
     readonly cwd: string | undefined;
     /** No person at the keyboard: Claude Code `entrypoint: 'sdk-cli'`, Codex `source: 'exec'`. */
     readonly headless: boolean;
     /** The change time that `since` compares (#7197 part 1). */
     readonly changed: Date;
   }
   ```

   Codex fills `cwd` from `session_meta` (#7197 part 2). Each store keeps its current methods for its own callers.

2. **Common facts on each adapter**, typed and agent-free:

   ```ts
   export interface Adapter<Session> {
     readonly agent: string;
     read(session: Session, options?: ReadOptions): Promise<ReadResult>;
     readonly facts: Facts;
   }

   export interface Facts {
     interrupts(trajectory: Trajectory): Interrupt[];
     toolDenials(trajectory: Trajectory): ToolDenial[];
     answers(trajectory: Trajectory): Answer[];
     prompts(trajectory: Trajectory): Prompt[];
   }

   interface Located {
     readonly trajectoryId: string;
     readonly stepId: number;
   }
   export interface Interrupt extends Located {}
   export interface ToolDenial extends Located {
     readonly toolCallId: string;
     readonly tool: string;
     readonly by: 'hook' | 'permission';
     /** The text the agent read: the hook's words, or the permission message. */
     readonly reason: string;
   }
   export interface Answer extends Located {
     readonly answers: readonly {
       question: string;
       answer: string;
       notes?: string;
     }[];
   }
   export interface Prompt extends Located {
     readonly form: 'typed' | 'command' | 'bash';
     readonly text: string;
   }
   ```

   Each adapter fills each reader from its own `extra`. An agent that does not record a fact returns `[]`: on 2026-12-04, the 300 newest Codex rollouts held no approval decision and no user-input request, so Codex fills `interrupts` and `prompts` only. The per-agent readers (`claudeCodeToolDenials()` and the others) stay, with every detail of their agent (`denialKind`, `decision`, `during`, `reason`, pasted blocks), as vendor attributes sit beside the semantic conventions. The trajectory stays plain ATIF: nothing new goes into `Step` or `extra`.

3. **Memory writes are a store fact**, because only the store knows where a session's memory lives: `Store.memoryWrites(listing, trajectory)`, `[]` for an agent with no memory folder (#7197 part 3).

4. **An unreadable session** gets the diagnostic code `unreadable_session` (#7197 part 4).

5. A new agent is one new `Adapter` and one `Store`; every consumer that holds `Store[]` reads it with no change.

## Considered options

- **New ATIF step kinds or typed objects in `extra`.** Rejected again for ADR 0012's reasons.
- **One reader that dispatches on `trajectory.agent.name` through a registry.** Rejected: a global registry, and a trajectory read without its adapter could not be served. The facts belong to the adapter that wrote the trajectory.
- **The common facts in neveragain.** Rejected: each needs an agent's private `extra`, which is this package's knowledge, and a consumer outside neveragain (an eval, a viewer) needs the same facts.
- **Keep the per-agent readers only (today).** Rejected: each consumer repeats the per-agent glue, and a new agent changes every consumer.

## Status 2026-12-04, the implementation

Three points were settled in the code. `Store.memoryWrites()` returns `{ writes, diagnostics }`, so a `memory_changed_outside_tools` diagnostic is not dropped (ADR 0004). Codex's interrupt fact keeps the turns the user stopped (`interrupted`) or replaced with a new message (`replaced`), and leaves out `review_ended`, which no user did; `codexInterrupts()` keeps all three. `read()` still throws `SessionReadError`; `unreadable_session` is the code a consumer gives that error when it reports it as a diagnostic. Adding `facts` to `Adapter` changes the contract for an adapter a host wrote itself: it must add `facts`. Measured on one real day: Claude Code 218 sessions, every fact equal to its per-agent reader (44 interrupts, 402 tool denials, 294 answers, 490 prompts, 81 memory writes), `changed` equal to the file time in all 218; Codex over 7 days, 8 threads, 3 interrupts and 25 prompts.
