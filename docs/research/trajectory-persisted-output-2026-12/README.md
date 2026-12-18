# How should @deepagents/trajectory give the full text of a tool output that Claude Code saved outside the transcript? (#9076)

Verdict: add a store fact beside `memoryWrites`: `Store.persistedOutputs(listing, trajectory)`. It returns the full text of each tool output that the agent saved outside its transcript, and a diagnostic for each saved output whose file is gone. `Facts.toolCalls` does not change: `result` stays the preview, which is what the agent saw. A consumer that archives outputs joins the two by `toolCallId`. The Claude Code store finds the file by its name in the session's own `tool-results/` folder, never by the absolute path the transcript records, because on this machine that path is gone for 12,090 of 45,815 saved outputs, and 12,057 of those are in the session's `tool-results/` under the same name. The Codex store returns none: Codex cuts a long output inside the rollout and saves no copy.

Inferred: kind = design proposal over a repo-map and two probes of the real Claude Code folder on devbox (`~/.claude`, the first 400 project folders). Owner's go of 2026-12-18 on #9076: "paper first", no code before his review.

## The problem as a consumer meets it

Claude Code saves a large tool output to `<project>/<session-id>/tool-results/<name>.txt` (or `.json`). The transcript keeps a `<persisted-output>` preview of about 2 KB with the path. Today `adapter.facts.toolCalls(trajectory)` gives that preview as `result` (src/facts.ts:85-89 says so). agent-backlog's bronze layer (#9067, `@agent-backlog/coding-agent-sessions`) copies `result` into its `tool_calls` stream and never deletes a row. When Claude Code later removes the session folder, the full output is gone, and the archive holds only the preview.

Before:

```ts
const { trajectory } = await store.adapter.read(listing.session);
store.adapter.facts.toolCalls(trajectory)[0].result;
// '<persisted-output>\nOutput too large (60KB). Full output saved to: …\n\nPreview (first 2KB):\n…'
```

After:

```ts
const { trajectory } = await store.adapter.read(listing.session);
const calls = store.adapter.facts.toolCalls(trajectory); // unchanged: result is the preview
const { outputs, diagnostics } = await store.persistedOutputs(
  listing,
  trajectory,
);
outputs[0];
// { trajectoryId, stepId, toolCallId: 'toolu_1', text: '<the 60,000-character output>' }
```

## Proposed API

```ts
export interface Store<Session> {
  readonly adapter: Adapter<Session>;
  sessions(options: { since: Date }): AsyncIterable<Listing<Session>>;
  memoryWrites(
    listing: Listing<Session>,
    trajectory: Trajectory,
  ): Promise<MemoryWrites>;
  /**
   * The full text of each tool output that the agent saved outside its
   * transcript, which keeps only a preview of it, and the diagnostics of
   * reading them (ADR 0004); none for an agent that saves no output elsewhere.
   */
  persistedOutputs(
    listing: Listing<Session>,
    trajectory: Trajectory,
  ): Promise<PersistedOutputs>;
}

export interface PersistedOutputs {
  readonly outputs: readonly PersistedOutput[];
  readonly diagnostics: readonly Diagnostic[];
}

/** A tool output the agent saved outside its transcript, in full. */
export interface PersistedOutput extends Located {
  readonly toolCallId: string;
  readonly text: string;
}
```

One new `DiagnosticCode`: `missing_persisted_output`, "the transcript names a saved output whose file is gone", with the tool call id in its message.

- It is a store fact for the same reason as `memoryWrites` (ADR 0013, decision 3): only the store knows where a session's files live.
- Zero-consumer test: passes. "A tool output the agent saved elsewhere, in full" is a fact about the session's files, true for an archive, a viewer or a replay, not a host's wish.
- Name: Claude Code's own words are `<persisted-output>`, `persistedOutputPath` and `persistedOutputSize`.

## How the Claude Code store reads them

1. For each tool call with a result in the trajectory and its subagents (`walkToolCalls`, src/steps.ts:45), take the pointer from `extra.claude_code.tool_use_result.persistedOutputPath` when it is a string. Otherwise parse the preview's header, `Full output saved to: <path>`, with parse-cc's pattern. A result with neither is not persisted.
2. Find the file by its name under `<project>/<session-id>/tool-results/`, the main session's folder, also for a subagent's call. Never open the recorded absolute path.
3. Read a `.txt` file as text. A `.json` file holds content blocks (parse-cc's `loadPersistedOutput` parses it so): join their text parts as `resultText` (src/steps.ts:60) does.
4. When the file is gone, add one `missing_persisted_output` diagnostic and no output for that call. Any other read error propagates.

The Codex store returns `{ outputs: [], diagnostics: [] }`.

## Findings

| Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Evidence                                                              | Proof                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- | --------------------- |
| 48,365 tool results in 13,001 transcripts are `<persisted-output>` previews.                                                                                                                                                                                                                                                                                                                                                                                                                                                         | probe `persisted-probe.mjs` over `~/.claude`, 400 project folders     | probed                |
| 45,761 of them (95 %) carry `toolUseResult.persistedOutputPath`; 2,604 carry no such field (for example WebFetch, whose `toolUseResult` is `{ bytes, code, codeText, result, durationMs, url }`), so the preview header is the only pointer for them.                                                                                                                                                                                                                                                                                | same probe                                                            | probed                |
| Of the 45,761 recorded paths, 33,671 exist, and each of those but 2 has the recorded `persistedOutputSize`.                                                                                                                                                                                                                                                                                                                                                                                                                          | same probe                                                            | probed                |
| A second run over the first 120 project folders (48,413 previews): 12,090 of the 45,815 recorded absolute paths do not exist, and 12,057 of them (99.7 %) exist under the same file name in the session's own `tool-results/`. Every stale path is under the same root (`/Users/ezzabuzaid/.claude`), so the project or session folder moved inside it. All 2,598 previews without `persistedOutputPath` match the header pattern, and 1,769 of their files exist by name. Every recorded `persistedOutputPath` names a `.txt` file. | probe `resolve-probe.mjs`                                             | probed                |
| A subagent's saved output is in the main session's `tool-results/`: 31,283 of the paths recorded in subagent transcripts point there.                                                                                                                                                                                                                                                                                                                                                                                                | `persisted-probe.mjs`                                                 | probed                |
| parse-cc 0.2.0 parses the header with `^<persisted-output>\nOutput too large \(([^)]+)\)\. Full output saved to: ([^\n]+)\n\nPreview \(first [^)]+\):\n([\s\S]*)$` and reads the absolute path; a `.json` file is `ContentBlock[]`.                                                                                                                                                                                                                                                                                                  | `npm pack parse-cc@0.2.0`, dist/persisted-output.js                   | read                  |
| Codex saves no output outside the rollout: long output is cut in place (`<truncated … />` markers).                                                                                                                                                                                                                                                                                                                                                                                                                                  | 18 rollouts in `~/.codex/sessions`; no output folder under `~/.codex` | probed (small sample) |
| `toolCallFacts` keeps the preview, and no code under src reads `tool-results/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                      | src/facts.ts:85-89, 111-130; trajectory-gaps-verified probe           | probed                |

How the probes worked (Node scripts run on 2026-12-18 over the real `~/.claude/projects`): `persisted-probe.mjs` reads every `*.jsonl` (main and `subagents/`) of the first 400 project folders, keeps each `tool_result` whose text starts with `<persisted-output>`, and counts the user entries whose `toolUseResult.persistedOutputPath` is a string, whether that path exists, whether its size equals `persistedOutputSize`, and whether it lies under the session's own `tool-results/`. `resolve-probe.mjs` runs the same walk over the first 120 folders, and for each recorded path that does not exist, checks `<project>/<session-id>/tool-results/<file name>`. For a preview with no recorded path, it takes the path from the header line `Full output saved to: <path>` and checks the same folder.

## Considered options

- **Put the full text in `extra.claude_code` at `read()` and add a field to the tool call fact.** Rejected. ADR 0013 says "nothing new goes into `Step` or `extra`". Every `read()` would pay the file reads, also for the readers that never need them. And the agent-free fact would gain a field that only Claude Code fills.
- **Make `Facts.toolCalls` read the files.** Rejected. Facts are pure, synchronous functions of the trajectory, and every adapter implements them. parse-cc also keeps the parse (pure) apart from the load (I/O).
- **Replace the observation's content with the full text.** Rejected. ATIF records what the agent observed, and an eval rule needs what the agent saw: the preview.

## Cost

- A host that writes its own `Store` must add `persistedOutputs`. This is the same cost ADR 0013 names for `memoryWrites`.
- agent-backlog (#9067): its `tool_calls` stream calls `persistedOutputs` once per session it reads, joins by `(trajectoryId, toolCallId)`, and raises its `readerVersion`, so the sessions it already copied are read again while their files are still there.

## Tests

Integration tests through `ClaudeCodeStore` and `CodexStore` from `@deepagents/trajectory`:

1. A result with `persistedOutputPath` gives the full text of its `.txt` file.
2. A result whose `toolUseResult` has no `persistedOutputPath` gives the full text through the preview header.
3. A recorded path under another root (a moved project folder) still gives the full text from the session's `tool-results/`.
4. A `.json` file gives the text of its content blocks.
5. A subagent's call gives the file from the main session's `tool-results/`.
6. A saved output whose file is gone gives no output and one `missing_persisted_output` diagnostic.
7. `CodexStore.persistedOutputs` gives none.

## After the owner's go

Amend ADR 0013 (decision 3 names the second store fact), then build it in one commit with the tests above, then move agent-backlog #9067's `tool_calls` stream onto it.
