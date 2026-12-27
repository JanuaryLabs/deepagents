### General rules

- Always ask more questions using AskUserQuestionTool until you have enough context to give an accurate & confident answer.

- **Reproduce first.** For any bug fix — even with a pre-diagnosed root cause — reproduce the failure live (a throwaway scratchpad script against the real CLI/API/library) before writing the red test or the fix. Reproduction confirms the diagnosis, yields real fixture payloads for tests, and surfaces adjacent breaks the diagnosis missed.

- **Prove a pitch's claims.** A claim about current behavior that a recommendation or a delete rests on ("this branch never fires", "this path settles early") gets a probe or a red test before it drives the decision; until then the pitch calls it unproven. Two #5807/#5804 claims read from source were wrong once probed.

- **Cite a package call site before proposing new capability.** A gap that only a demo, eval, or test exercises is not a gap. Name the `packages/` call site (file:line) that needs the capability, or drop the proposal — never justify it with a deployment scenario nobody has wired up. A consumer repo's need is no call site either: the consumer meets it with seams it already owns. For example, Meddit turns its citation markers into AI SDK citations in the `ChatTransport` it injects and in the history it loads, not through a Zukhruf transform option (#5889, #5944).

- **Own only what the AI SDK lacks.** [docs/aisdk-parity.md](./docs/aisdk-parity.md) gives each concept the repo owns a verdict against the AI SDK and the `vercel` / `vercel-labs` packages. Read its row before building or keeping framework code around model calls, tools, streams or steps. `node .claude/skills/aisdk-parity/scripts/delta.ts` lists what upstream shipped since the ledger's check, and the `aisdk-parity` skill turns that into verdicts and backlog items. Our own packages, `@deepagents/elements` included, are not an AI SDK route: when a native seam exists and our code hides it, the fix passes the seam through, as #5889 did for AI SDK stream transforms (`defineAgent`'s `transform`, 2026-11-30).

- **A live path is no reason to keep a workaround.** When a probe shows our hand-rolled code still fires on some path, find what the AI SDK (or Codex, for parity) owns for that path, adopt it, and move every consumer to it, rather than deleting less (#5804 removed the whole guardrail feature this way).

- **No backward compatibility.** Delete old or unused API outright, public exports of published packages included: no aliases, deprecations, migration paths or "nothing breaks" options, and no question to the owner about breaking npm users. Consumers move to the new form. This overrides a generic skill rule that treats public exports as not removable.

- **Force the deployment into the design.** Design for several processes on any number of hosts, with ownership held in the shared store. Never shape a design around today's host (one Mac mini, one VM): no "one process is enough for now" and no host-local lock as an option.

## Testing

- Focus on **integration tests** that test entire flows, not unit tests for individual functions.
- **No test-only side doors to internal classes.** Never add package `imports` aliases, extra build entry points, or `internal.ts` re-exports so tests can construct something the public barrel deliberately hides. If a test can't reach behavior through the public surface, rewrite the test to drive the public API (e.g. `AgentRuntime.deliver`/`work`), not the internals — test as a user would use it.
- Claims about pg-boss delivery, retry or a wake's time run on the real queue (`PgBossWakeScheduler` on PGlite with pg-boss's `TestClock`), never on `RecordingWakeScheduler`, which records wakes and delivers none: pg-boss moves a failed job's `start_after` on every retry, and a fake that redelivered with the original `runAt` hid a retry defect until #5135 step 9 (#5695).
- Before adding test utilities, read [TEST_PRIMITIVES.md](./TEST_PRIMITIVES.md). Prefer its native Node.js APIs; reserve `@zukhruf/testing` for domain-free primitives, not shared fixtures or product-specific harnesses.

### Running tests

```sh
npx nx run <project>:test -- --test-timeout=60000 test/file.test.ts
npx nx run <project>:test -- test/file.test.ts '--test-name-pattern=two words'
```

- The `@zukhruf/nx/test` plugin in `nx.json` infers `test` targets from `*.test.*`
  files outside Vitest projects. The default per-test timeout is 300 seconds;
  `nx.json` enables module mocks and builds before tests.
- **Put test files and Node flags after `--`.** File paths are relative to the project root, and a
  named file replaces the project's test selection. Quote a word once, as above: a space and a `|`
  arrive whole, but a second shell reads a `$`, a backtick and a backslash. The pattern is a regular
  expression, so write `.` for each of those: `'--test-name-pattern=costs .5 now'`.
- **After a filtered run, find the test's own name in the output.** A file where no test matches
  still counts as one passed test, under its path, and the run exits 0. `suites 0` in the summary
  means that no test ran.
- Compaction, devtool-history and trajectory set their own `args` (a timeout of 10 seconds and all
  of `src`), which Nx adds after your words, so a file or a `--test-timeout` after `--` has no
  effect there. Only for these, replace them: `--args='--test-timeout=60000 src/file.test.ts'`. Nx
  pastes `--args` into the shell command as it is: a space splits a word and a `|` starts a pipe.
- **Do not run a project's tests with a bare `node --test`.** The target builds the project and
  its dependencies first, and the shell guard of the `coding` plugin refuses the bare form
  (`packages/shell-traps/src/shell-traps.ts` in the agent-plugin repo). Database classes
  share servers without runner setup; a shared server ends with its last user. See
  [TEST_PRIMITIVES.md](./TEST_PRIMITIVES.md).
- **Tests use devbox's local Docker engine.** `DOCKER_HOST` points at devbox's own socket, and `@zukhruf/docker` ignores `DOCKER_CONTEXT` while `DOCKER_HOST` is set (zukhruf `packages/docker/src/context-store.ts`), so no command needs a context pin, and a context set elsewhere, such as `limerence-dokploy` (Meddit's production host), cannot move the tests there.
- `nx run <project>:typecheck` runs only `tsc --build`: no ESLint and no Prettier. Before committing, run
  `npx eslint <files>` and `npx prettier --check <files>` on what you changed, test files included. The
  commit hook checks formatting and the pre-push gate runs each affected project's `lint`, `build`,
  `typecheck` and `api-report` targets on the pushed commit (after `NewestRelease`, which moves every
  `@zukhruf` package to its newest release and asks you to push again). A change to a published package's
  public API shows as a diff of its committed `etc/*.api.md`; regenerate them with
  `npx nx run-many -t api-report:update`. Lint refused a type assertion in a test that typecheck had
  passed, and only typecheck sees a test file's type errors. The `lint` target is `eslint . --fix`, so it
  rewrites files.
- Run Nx build, test, and typecheck invocations sequentially in a shared checkout.
  Typecheck can rebuild dependencies and delete output directories that another
  test is importing. Use one `nx run-many` task graph or isolated worktrees when
  parallel verification is needed.

### Test import rules

- **Always use package module specifiers** in test files, not relative source paths:

  ```typescript
  // ✅ CORRECT
  import { tables, Sqlite } from '@deepagents/text2sql/sqlite';

  // ❌ WRONG - causes type mismatches
  import { tables } from './index.ts';
  ```

- **Why**: TypeScript treats private class members (`#field`) as unique per class declaration. Mixing imports from built packages and source files creates two incompatible types.

## Demos

- **A demo showcases its feature unconditionally.** No `--no-<feature>` opt-out flags, no
  `start:no-<feature>` script aliases, no parallel "plain" entry points. The capability-absence
  path is proven by the package's integration test (e.g. `schedules-http.integration.test.ts`
  composes `http(runtime)` without `schedulesHttp`), never by a second way to run the demo.

## Package overview

### @deepagents/context (`packages/context`)

A domain-agnostic context management system for formatting context fragments into different prompt styles.

**Key Features:**

- **Multi-format Rendering** - XML, Markdown, TOML renderers for different LLM prompt styles
- **Context Store** - Persistent storage in one `ContextStore` class over a SQLite, Postgres or SQL Server database that the host builds
- **Skills Module** - Anthropic-style progressive disclosure with skills fragment
- **Token Estimation** - Estimate token usage across different models
- **Graph Visualization** - Visualize context graphs with branching and checkpoints

### @deepagents/sandbox (`packages/sandbox`)

Places where an agent's commands run, apart from the host, and the bash toolkit that reaches them. `@deepagents/context` imports it; it never imports context.

**Key Features:**

- **Sandbox Contract** - `SandboxSession`, `ChatSandbox`, `SandboxEnvironment` and `SandboxNotFoundError` at the root
- **Backends** - Docker, Apple `container`, microsandbox, Daytona, host (MXC, SRT) and virtual (just-bash), each on its own subpath (`@deepagents/sandbox/docker`, …)
- **Bash Toolkit** - `createBashTool`, the read-file tool and `withHostOnlyToolMetadata`
- **File Changes** - strace file-change tracking on `@deepagents/sandbox/strace`

### @deepagents/text2sql (`packages/text2sql`)

AI-powered natural language to SQL. Ask questions in plain English, get executable queries.

**Key Features:**

- **Natural Language to SQL** - Convert questions to validated, executable queries
- **Multi-Database Support** - PostgreSQL, SQLite, and SQL Server adapters
- **Schema-Aware** - Automatic introspection of tables, relationships, indexes, and constraints
- **Teachables** - Inject domain knowledge via terms, hints, guardrails, examples, and more
- **Conversational** - Multi-turn conversations with history and user memory
- **Explainable** - Convert SQL back to plain English explanations
- **Safe by Default** - Read-only queries, validation, and configurable guardrails

**Teachable Types:** `term`, `hint`, `guardrail`, `example`, `explain`, `clarification`, `workflow`, `quirk`, `styleGuide`, `analogy`

### React chat UI (`packages/react`)

`@deepagents/react-input` is the headless chat composer (the `Composer` parts in `./browser`). `@deepagents/react-genai` gives them the chat kit's look (`ChatComposer`).

- A chat-composer part that consumer repos copy (the `@genui/*` packages of text2sql and blackboard, such as dictation) moves here, not to zukhruf: headless in react-input, the look in react-genai.
- Composer behavior follows the ChatGPT/Codex desktop app. Read its installed Electron bundle with the `baoyu-electron-extract` skill (with `--skip-format`), not docs or memory.
- react-genai's chat rendering came from text2sql's `packages/genai` (71eeb1e6), so its reasons live in that repo. Before you change how it renders (`normalizeStreamdownChildren`, `MarkdownParagraph`), read the history there: `git log --all -- '**/<file>*'` in `~/Desktop/January/text2sql`, each commit's message and test cases. Its 63 normalizer cases are block layout elements on lines of their own (#5901).
- Test a react-genai rendering change on a consumer's real model output, with its bold, italic, links and inline code, in both static and streaming mode, and run the consumer's own render probe before the release. #5901 passed 14 tests of plain sentences. Then real answers, whose cited paragraphs mostly hold bold, still rendered as a `<div>` (#5911).

---

### Building packages

To build a package, use the following command:

```sh
nx run <package-name>:build
```

For example, to build the `context` package, run:

```sh
nx run @deepagents/context:build
```

### Running TypeScript files

The workspace's Node.js version runs TypeScript files directly without a separate build:

```sh
node path/to/file.ts
```

Include the file extension in relative imports:

```ts
import { someFunction } from './some-file.ts';
```

Node.js requires these extensions to resolve modules.

### Running evals

Pass an eval file relative to `packages/text2sql/src/evals`:

```bash
nx run @deepagents/text2sql:eval sql-create-context/sql-create-context.eval.ts
```
