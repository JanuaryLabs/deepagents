# Every store and adapter gives the same facts, so a consumer needs no agent name

Status: Proposed 2026-12-04, for Ezz's review (neveragain #7209, deepagents #7197). It amends ADR 0012 and ADR 0008; no code until the ruling.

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

## Decision (proposed)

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
