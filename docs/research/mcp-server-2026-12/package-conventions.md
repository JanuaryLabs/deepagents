# What must a new public library package in deepagents look like, on paper first and as a scaffold later?

Verdict: Copy the paper shape of `packages/trajectory` (its first commit a1cf6558 is a brand-new package on paper, not a move) and the scaffold of `packages/team` (c0227f4a, the newest public Node library). The glossary file in this repo is `CONTEXT.md`, not `GLOSSARY.md`: all six sibling packages, nx.json and the inferred test target name `CONTEXT.md`. A push to main with a releasing commit publishes any package that is not `"private": true` with no manual step; the paper stage publishes nothing.
Inferred: none

Paths are relative to the root of this repo. A path that starts with `zukhruf/` is in the sibling repo zukhruf. State read on 2026-12-24 at HEAD 70e5dd3e.

Plan: 1 doc shape (repo skills, sibling READMEs, zukhruf guide); 2 template (git log, files at HEAD, root wiring); 3 rules (AGENTS.md, TEST_PRIMITIVES.md, parity ledger, eslint config); 4 MCP touch points (source, lockfile); 5 release (workflow, hooks, actions, npm, run logs); 6 git state.

## Findings

| Finding                                                                                                                                                                                                                                             | Evidence                                                                                                                                              | Proof  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| This repo has no docs guide for package READMEs, no `GLOSSARY-MAP`/`CONTEXT-MAP`, and no root `docs/adr`. Its `write-docs` and `update-docs` skills cover only the Fumadocs site (`apps/docs/app/docs/<pkg>/*.mdx`).                                | `.claude/skills/write-docs/SKILL.md:27`, `.claude/skills/write-docs/SKILL.md:42`; `ls docs/adr` fails; search list under Searched                     | probed |
| The written guide is zukhruf's. The lib-creator rulings say "The doc shape follows zukhruf". It names the glossary `CONTEXT.md`.                                                                                                                    | `zukhruf/docs/writing-package-docs.md:12`; the lib-creator skill's `references/RULINGS.md:77`                                                         | read   |
| Glossary file here: 7 tracked `CONTEXT.md`, 0 `GLOSSARY.md`. nx.json leaves `CONTEXT.md` out of the build inputs, and the inferred test target leaves it out of its inputs. A `GLOSSARY.md` would invalidate the build and test cache on each edit. | `nx.json:18`; `node_modules/@zukhruf/nx/dist/test/documentation.js:9`; `git ls-files`                                                                 | probed |
| Package ADRs live in `packages/<pkg>/docs/adr/`. A decision for several packages sits in one package's folder and the siblings link to it (sessions ADR 0001 spans three).                                                                          | `packages/sessions/docs/adr/0001-the-engine-stays-in-deepagents-agent-and-three-gap-packages-depend-away-from-it.md:3`; `packages/team/README.md:144` | read   |
| Paper precedent: 4 paper commits (a1cf6558 trajectory, 0669aa43 sandbox, 8a8bd009 sessions/team/providers, c9df01b2 eve). Each adds README.md, CONTEXT.md and `docs/adr/*` only.                                                                    | `git show --stat` of each                                                                                                                             | probed |
| Newest package of the same kind: `@deepagents/team`, c0227f4a, 2026-12-16. Newer adds are `eve` and `eve-testing`, both private.                                                                                                                    | `git log --diff-filter=A -- 'packages/**/package.json'`; `packages/eve/package.json:4`; `packages/eve-testing/package.json:4`                         | probed |
| No export has a source condition: each entry has `types`, `import`, `default`, all in `dist`. (`@zukhruf/source` is zukhruf's.)                                                                                                                     | `packages/team/package.json:18`                                                                                                                       | read   |
| `project.json` is required: it holds the `build` target and the tags. Every other target is inferred. There is no per-package eslint config, LICENSE or nx key in package.json.                                                                     | `packages/team/project.json:8`; `npx nx show project @deepagents/team --json`                                                                         | probed |
| Nx adds `npm:public` or `npm:private` from package.json `private`. Do not write that tag by hand.                                                                                                                                                   | `nx show project`: team `[npm:public, scope:gap]`, eve `[npm:private, scope:engine, engine:eve]`                                                      | probed |
| A public package may import only public workspace packages.                                                                                                                                                                                         | `eslint.config.mjs:73`                                                                                                                                | read   |
| The parity ledger has no row for an MCP server. Its one MCP row, X24, is the client plugin (verdict `partial`, keep). `mcp-handler` appears once, under "No row".                                                                                   | `docs/aisdk-parity.md:229`; `docs/aisdk-parity.md:93`; case-insensitive grep of `mcp` in the file                                                     | probed |
| No package hosts an MCP server, and none depends on `@modelcontextprotocol/*` directly.                                                                                                                                                             | lockfile scan and grep of all package.json files                                                                                                      | probed |
| `defineTool` is already exported by `@deepagents/agent`, and `eve/tools` exports the same name to `packages/eve`.                                                                                                                                   | `packages/agent/src/tool.ts:50`; `packages/agent/src/index.ts:23`; `packages/eve/src/team/team-tools.ts:4`                                            | read   |
| A first publish needs no manual step: team was on npm (7.113.0) under 5 minutes after its Release run started, from the feature commit alone, and four other new packages show the same registry pattern.                                           | `gh run view 49822243768 --log`; `npm view <pkg> time`                                                                                                | probed |
| The tree is clean, but main is 1 commit ahead of origin: 70e5dd3e (@zukhruf 0.8.738). The next push carries it. No `packages/mcp*` folder exists.                                                                                                   | `git status -sb`; `ls -d packages/mcp*`                                                                                                               | probed |

## 1. Doc shape (stage 1: paper)

### Files of the paper commit

`packages/<name>/README.md`, `packages/<name>/CONTEXT.md`, `packages/<name>/docs/adr/0001-….md` and on. No package.json, no tsconfig, no root file. Subject, from a1cf6558:

`docs(trajectory): the API on paper of @deepagents/trajectory, for review before any code`

The body says what the package is, the backlog item, that the folder has no package.json or tsconfig until each decision is ruled on, and what the owner already ruled.

### README: section order

Common order in trajectory, sandbox, sessions, team and providers (`grep -nE '^#{1,3} '`):

| #   | Section                                                                                                           | Present in                                        |
| --- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 1   | `# @deepagents/<name>` then the `>` banner, then 1 or 2 paragraphs on what it is                                  | all                                               |
| 2   | `## Scope`: a table `Now (first release)`, `Later`, `Never`                                                       | sandbox, sessions, team, providers, eve           |
| 3   | Task sections with an imperative title and a program: `## Give an agent a sandbox`                                | all                                               |
| 4   | Signature block, one `ts` fence: `## Signatures` (trajectory), `## The API` (eve), `## The seam, on paper` (team) | trajectory, team, eve                             |
| 5   | `## Imports`: one row per subpath or export group                                                                 | sandbox, sessions, team, providers                |
| 6   | `## What each call does underneath`: table `Call`, `Underneath`                                                   | trajectory, sandbox                               |
| 7   | `## Errors`: table `Error`, `When`, `What the caller does`                                                        | all                                               |
| 8   | `## Dependencies`                                                                                                 | sessions, team, providers, eve                    |
| 9   | `## Decisions`: table `ADR`, `Decision`                                                                           | sessions, team, providers, eve                    |
| 10  | `## Open`: table of question, the probe that settles it, result                                                   | sessions, team, eve                               |
| 11  | `## The same concepts in other systems`                                                                           | all                                               |
| 12  | `## Why not an npm package`: table `Package`, `Why it fails`                                                      | trajectory, sandbox                               |
| 13  | `## Who uses what`: table of consumer and what it uses                                                            | all                                               |
| 14  | `## What changes for a caller` (before and after)                                                                 | only packages that moved code; omit for a new one |

zukhruf's guide has a different fixed order: Use it, tasks, Errors, What the package does not do, Who uses it, The same concepts, API, Documentation, Development (`zukhruf/docs/writing-package-docs.md:33` to line 49). See Conflicts.

Banner, verbatim from a1cf6558 `packages/trajectory/README.md`:

<!-- prettier-ignore -->
```md
> **Design for review: no code yet.** This folder is the API on paper. It has no
> package.json and no tsconfig until each decision in [docs/adr](./docs/adr)
> has been ruled on.
```

After the ruling it becomes a status, as `packages/team/README.md:3`: `> **Design ruled on 2026-12-16 (#8732).** The code lives in this package (…)`.

"Underneath" row, verbatim (`packages/sandbox/README.md:266`): `| new DockerSandboxEnvironment(options) | no I/O |`.
Errors row, verbatim (`packages/team/README.md:129`): `| AgentThreadLimitError | the team's concurrency limit is full | wait or retry later |`.
Candidate row, verbatim (`packages/trajectory/README.md:749`): `| atifact 0.16.0 | Reads claude -p stream-json only, not stored sessions. |`.

### CONTEXT.md

Title `# <Name>: glossary`, a `>` status line, then one bullet per term: bold term, optional code name in parentheses, colon, definition. Verbatim (`packages/sessions/CONTEXT.md:12`):

<!-- prettier-ignore -->
```md
- **Tombstone** (`DeletedConversationStore`): the record that a conversation was deleted, kept so a late write of a deleted chat is refused.
```

Paper status line, from a1cf6558: `> Design for review: no code yet.`

### ADRs

- File: `NNNN-<the decision as a sentence, lower case, hyphens>.md`, from `0001` in each package. Example: `packages/team/docs/adr/0002-teamcontrol-the-six-codex-verbs-is-the-teams-only-seam.md`.
- Body: `# <sentence>`, a status paragraph on line 3, `## Context`, `## Decision`, `## Alternatives` or `## Considered options` (when options lost), `## Consequences`, sometimes `## Enforcement`. Heading count over the 33 ADRs of providers, sandbox, trajectory and eve: Context 33, Decision 32, Consequences 32, Alternatives 14, Enforcement 10, Considered options 7. Example: the same file, lines 1 to 29.
- Status on paper, verbatim (0669aa43): `Status: proposed for review (#7361, 2026-12-10).`
- Status after the ruling, verbatim (`packages/sandbox/docs/adr/0002-each-backend-is-its-own-subpath-and-the-root-imports-no-backend-sdk.md:3`): `Status: ruled by Ezz on 2026-12-10 in the paper review (#7361): a subpath per backend, over one root or subpaths only for optional SDKs.`
- A leaders table goes in `## Context` with `Tool`, `Shape`, `Source` (same ADR, line 11).

## 2. Scaffold template (stage 2): `packages/team` at HEAD

### Files

```
packages/team/CONTEXT.md  README.md  docs/adr/*  etc/team.api.md
packages/team/package.json  project.json  tsconfig.json  tsconfig.lib.json  tsconfig.spec.json
packages/team/src/index.ts  src/**/*.ts   test/*.integration.test.ts
```

### package.json (`packages/team/package.json:1` to line 58, trimmed to the fixed parts)

<!-- prettier-ignore -->
```json
{
  "name": "@deepagents/team",
  "version": "7.16.0",
  "license": "MIT",
  "repository": { "type": "git", "url": "https://github.com/JanuaryLabs/deepagents", "directory": "packages/team" },
  "bugs": { "url": "https://github.com/JanuaryLabs/deepagents/issues" },
  "homepage": "https://github.com/JanuaryLabs/deepagents#readme",
  "type": "module",
  "main": "./dist/index.js",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    "./package.json": "./package.json",
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js", "default": "./dist/index.js" }
  },
  "files": ["dist", "!dist/spec/**", "!**/*.tsbuildinfo", "!**/*.test.*"],
  "publishConfig": { "access": "public" },
  "dependencies": {
    "@deepagents/context": "7.16.0",
    "@zukhruf/sql": "^0.8.738",
    "zod": "^4.6.7"
  },
  "devDependencies": { "@zukhruf/parameterized-test": "^0.8.738" },
  "peerDependencies": { "pg": "^8.22.0" },
  "peerDependenciesMeta": { "pg": { "optional": true } }
}
```

- Version: `7.16.0`, the version every package here has on main. CI writes the real one (`MAINTAINERS.md:12`).
- Workspace siblings are exact (`7.16.0`); `@zukhruf/*` and third parties use `^`.
- No `scripts`, `engines`, `sideEffects` or `nx` key. `description` is optional: of the four manifests checked only trajectory has one (`packages/trajectory/package.json:5`). I advise one, since npm shows it.
- `ai`, `zod` and `hono` are plain dependencies here (`packages/agent/package.json:97`, `packages/agent/package.json:101`, `packages/agent/package.json:109`); an optional third party is an optional peer.

### project.json (`packages/team/project.json`, whole file)

<!-- prettier-ignore -->
```json
{
  "name": "@deepagents/team",
  "$schema": "../../node_modules/nx/schemas/project-schema.json",
  "sourceRoot": "packages/team/src",
  "projectType": "library",
  "tags": ["scope:gap"],
  "targets": {
    "build": {
      "executor": "@nx/esbuild:esbuild",
      "outputs": ["{options.outputPath}"],
      "options": { "assets": [] }
    }
  }
}
```

- `scope:gap` bans importing `scope:engine` projects, `eve` and `@workflow/*` (`eslint.config.mjs:79` to line 81). `packages/sandbox` and `packages/text2sql` have empty tags.
- A subpath needs `additionalEntryPoints`, and `esbuildOptions.splitting: true` when entries share a class (`packages/sandbox/project.json`; its loader block is repeated there).

### tsconfig files

- `tsconfig.json`: extends `../../tsconfig.base.json`, `files: []`, `include: []`, references `./tsconfig.lib.json` and `./tsconfig.spec.json`.
- `tsconfig.lib.json`: `rootDir: src`, `outDir: dist`, `tsBuildInfoFile: dist/tsconfig.lib.tsbuildinfo`, `emitDeclarationOnly`, `forceConsistentCasingInFileNames`, `types: ["node"]`; `exclude: ["src/**/*.test.ts"]`; `include: ["src/**/*.ts", "../../global.d.ts"]`; one reference per workspace dependency (`../context/tsconfig.lib.json`). The pre-commit `Sync` step stages tsconfig changes (`.husky/pre-commit:14`).
- `tsconfig.spec.json`: `rootDir: .`, `outDir: dist/spec`, `tsBuildInfoFile: dist/tsconfig.spec.tsbuildinfo`, `types: ["node"]`; includes `src/**/*.test.ts`, `src/**/*.spec.ts`, `test/**/*.ts`, `../../global.d.ts`; references `./tsconfig.lib.json`.
- Base compiler rules to write for: `erasableSyntaxOnly` (no enum, no parameter properties), `verbatimModuleSyntax`, `allowImportingTsExtensions` (`tsconfig.base.json:22` to line 24).

### Root wiring in the same commit

| File                                      | Edit                                                             | Needed because                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `tsconfig.json`                           | add `{ "path": "./packages/<name>" }`                            | `tsconfig.json:31` is team's                                                   |
| `nx.json`                                 | add `"@deepagents/<name>"` to the esbuild `external` list        | `nx.json:111` to line 131; without it a dependent may bundle a copy (unproven) |
| `package-lock.json`                       | `npm install` in the root                                        | the `LockfileSync` hook (`.husky/pre-commit:20`)                               |
| `README.md`                               | one row in the Packages table, by hand                           | `README.md:8`; c0227f4a did it                                                 |
| `packages/<name>/etc/<name>.api.md`       | `npx nx run @deepagents/<name>:api-report:update`                | API report below                                                               |
| `packages/devtool/host/ui/src/styles.css` | generated `@source` line, only if devtool-ui reaches the package | c0227f4a diff; generator set at `nx.json:93`                                   |
| `docs/aisdk-parity.md`                    | a row for the MCP server concept                                 | `docs/aisdk-parity.md:3`: the ledger "lists each concept the repo owns"        |

No edit: `workspaces` (`packages/*` covers it), root eslint config, release config.

Targets inferred for team (nx show project): lint, lint:overrides, typecheck, build-types, build-deps, watch-deps, test, format, format:check, api-report, api-report:update, nx-release-publish. Plugins: `nx.json:25` to line 86. API reports are one per `exports` entry with types (`packages/sandbox/etc` has 10). `packages/eve` (private) gets no api-report target.

## 3. Rules that bind this package

| Rule (quoted)                                                                                                                                            | Source                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| "Cite a package call site before proposing new capability. … Name the `packages/` call site (file:line) that needs the capability, or drop the proposal" | `AGENTS.md:9`            |
| "Own only what the AI SDK lacks. … Read its row before building or keeping framework code around model calls, tools, streams or steps."                  | `AGENTS.md:11`           |
| "No backward compatibility. Delete old or unused API outright"                                                                                           | `AGENTS.md:15`           |
| "Force the deployment into the design. Design for several processes on any number of hosts, with ownership held in the shared store."                    | `AGENTS.md:17`           |
| "Prove a pitch's claims." (a probe or a red test)                                                                                                        | `AGENTS.md:7`            |
| "Focus on integration tests that test entire flows, not unit tests for individual functions."                                                            | `AGENTS.md:21`           |
| "No test-only side doors to internal classes. Never add package `imports` aliases, extra build entry points, or `internal.ts` re-exports"                | `AGENTS.md:22`           |
| "Before adding test utilities, read TEST_PRIMITIVES.md. Prefer its native Node.js APIs"                                                                  | `AGENTS.md:24`           |
| "Always pass `--test-timeout=<ms>` to direct `node --test` runs."                                                                                        | `AGENTS.md:38`           |
| "Always use package module specifiers in test files, not relative source paths"                                                                          | `AGENTS.md:58`           |
| "A demo showcases its feature unconditionally."                                                                                                          | `AGENTS.md:72`           |
| "A wait in a test ends at the test's own limit, `t.signal`, never at a number of its own"                                                                | `TEST_PRIMITIVES.md:29`  |
| "Use `HttpServer` of `@zukhruf/net/http` for a disposable loopback server"                                                                               | `TEST_PRIMITIVES.md:130` |

- **The call-site rule conflicts with this build.** The package has no call site under `packages/` and no consumer moves yet. The owner's ruling "BUILD IT now" in backlog #10096 (decisions 2 and 4) is the exception. Quote it in ADR 0001.
- **No lifecycle hooks:** not in AGENTS.md; it is in the owner's global CLAUDE.md, and lint enforces it at error (`tests/no-test-lifecycle-hooks`). Also error for tests: `tests/no-own-wait-limit`, `no-wall-clock-bound`, `no-timer-race`, `node-test/require-throws-expectation` (probed with `eslint --print-config`).
- **Clock as a required input:** "`clock` is required" (`packages/text2sql/README.md:644`); host gives `globalThis` (`packages/team/README.md:28`). Type it from `@zukhruf/async`, narrowed: `Pick<WallClock, 'Date'>` (`packages/providers/docs/adr/0002-providers-takes-its-clock-from-zukhruf-async.md:13`). General rule: `zukhruf/docs/adr/0004-a-library-that-waits-takes-the-clock-as-an-input.md:1`. Lint enforces it only for trajectory and React sources (`eslint.config.mjs:133`, `eslint.config.mjs:149`), so a new package adds its own block if it wants the check.
- **Env from the caller:** trajectory bans `process.env` (`eslint.config.mjs:150`). `zukhruf/no-node-env` is on for all; eve gives every option with no default (`packages/eve/docs/adr/0004-the-world-runs-on-a-host-pool-and-refuses-to-boot-on-a-setting-that-breaks-the-design.md:21`).
- **Manifest rules at error:** `manifest/dependency-checks`, `no-grab-bag-package`, `no-truncated-description`, `require-repository-directory` (probed).

### Error classes

- House form: one class per file, `extends Error`, literal `name`, no base class. Whole file `packages/team/src/agent-thread-limit-error.ts`:

<!-- prettier-ignore -->
```ts
/** A sub-agent turn refused because its tree already runs maxConcurrentThreadsPerSession - 1 sub-agents. */
export class AgentThreadLimitError extends Error {
  override readonly name = 'AgentThreadLimitError';

  constructor() {
    super('agent thread limit reached');
  }
}
```

- `@zukhruf/errors` `ErrorScope` has one user in the repo, text2sql, because several bundles hold a copy of the class: `const errors = new ErrorScope('@deepagents/text2sql');` and `static { errors.brand(this, 'UnreadableSql'); }` (`packages/text2sql/src/lib/adapters/policy/source-policy.ts:37`, `packages/text2sql/src/lib/adapters/policy/source-policy.ts:50`). It makes `instanceof` work across copies.
- Lint at error on every package: `zukhruf/one-error-scope`, `no-foreign-error-scope`, `unique-error-name`, `no-leaf-error-subclass`. Advice: brand the errors if hosts will test them with `instanceof`; both forms pass the house style.

## 4. MCP and naming touch points

### `defineTool` (`packages/agent/src/tool.ts:50` to line 80)

<!-- prettier-ignore -->
```ts
export function defineTool<INPUT, OUTPUT, CONTEXT extends Record<string, unknown>>(
  definition: ZukhrufTool<INPUT, OUTPUT, CONTEXT> & { execute: ToolExecuteFunction<INPUT, OUTPUT, CONTEXT> },
): ZukhrufTool<INPUT, OUTPUT, CONTEXT> & { execute: ToolExecuteFunction<INPUT, OUTPUT, CONTEXT> };
```

Five overloads. It returns its argument as is, "like the AI SDK's `tool()`" (line 77). It types an AI SDK tool that an agent calls, plus `recovery?: 'idempotent'`. It is not an MCP definition. `@deepagents/agent` also exports defineAgent, defineInstructions, defineSandbox and defineStack; `@deepagents/elements` has defineElements.

### `@deepagents/agent/mcp` (client)

- `mcp({ name, connect, connectTimeoutMs = 30000, toolTimeoutMs = 300000 }): AgentPluginDefinition` (`packages/agent/src/plugins/mcp/index.ts:45`).
- Words: plugin, server name, connect, tool catalog, model tool name `mcp__<server>__<tool>`, wall time.
- Dependency `@ai-sdk/mcp ^2.0.117` (`packages/agent/package.json:76`).
- `packages/eve` has no MCP subpath: its README rejects a wrapper (`packages/eve/README.md:21`); it uses eve's own MCP connections.

### Lockfile (probed by parsing `package-lock.json`)

| Package                          | Installed | Depended on by                                                                          |
| -------------------------------- | --------- | --------------------------------------------------------------------------------------- |
| `@ai-sdk/mcp`                    | 2.0.117   | `@deepagents/agent`, `@ai-sdk/react`                                                    |
| `@modelcontextprotocol/server`   | 2.4.0     | shadcn `^2.3.1`, supergateway `2.4.0` exact, `@modelcontextprotocol/node` peer `^2.4.0` |
| `@modelcontextprotocol/client`   | 2.4.0     | supergateway                                                                            |
| `@modelcontextprotocol/core`     | 2.4.0     | server, client                                                                          |
| `@modelcontextprotocol/node`     | 2.1.2     | supergateway                                                                            |
| `@modelcontextprotocol/sdk` (v1) | 1.32.2    | supergateway                                                                            |

- supergateway 4.5.0 comes from `demo/zukhruf-simple`; shadcn from `@zukhruf/shadcn`.
- npm latest on 2026-12-24: server, client and core 2.6.0; sdk 1.32.3; hono 2.0.2; node 2.1.3. So 2.4.0 is only transitive: declare `^2.6.0`. supergateway's exact pin will probably keep a nested 2.4.0 (unproven).
- Installed server 2.4.0: engines `node >=20`, depends on `zod ^4.2.0`; exports `.`, `./stdio`, `./ext/skills`, `./ext/skills/node`, `./validators/ajv`, `./validators/cf-worker`, `./_shims`.

### Package names (all under `packages/`)

| Folder                                                                                                              | npm name                                           | Visibility |
| ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------- |
| agent, compaction, context, elements, evals, experimental, providers, sandbox, sessions, team, text2sql, trajectory | `@deepagents/<folder>`                             | public     |
| devtool/host                                                                                                        | `@deepagents/devtool`                              | public     |
| devtool/history                                                                                                     | `@deepagents/devtool-history`                      | public     |
| react/formatters, react/genai, react/input                                                                          | `@deepagents/react-formatters`, `-genai`, `-input` | public     |
| eve, eve-testing                                                                                                    | `@deepagents/eve`, `@deepagents/eve-testing`       | private    |

Precedent: one plain noun for the domain, folder equal to the npm name's last part. `@deepagents/mcp`, `mcp-server`, `mcp-framework` and `mcp-kit` all answer E404 on npm (free, or private and hidden from an anonymous read). `@deepagents/mcp` would sit beside `@deepagents/agent/mcp`, the client.

## 5. Release flow

### What a push does

1. **commit-msg** (`.husky/commit-msg:12` to line 17): NxReleaseScope (no second "): " in the subject), NoBreakingChange (no `!`, no `BREAKING CHANGE:`), NoAttributionTrailer (no Co-authored-by or Claude-Session trailer), ReleaseType (shipped files need a releasing type), FixTest, ConsumerItems. The last one: a commit that changes `etc/*.api.md` of a published package needs a trailer `Consumers: <repo>#<id>` or `Consumers: none`. Whether a newly added report counts as a change is unproven; add `Consumers: none`.
2. **pre-push** (`.husky/pre-push:21` to line 26): MergeUpstream, NewestRelease of `@zukhruf` (may add a commit and ask to push again), then lint, build, typecheck, api-report on the pushed commit.
3. **Release workflow** on every push to main; it does not wait for CI (`.github/workflows/release.yml:3`, `.github/workflows/release.yml:11`). Steps: `npm whoami` with `NPM_ACCESS_TOKEN`; version in the runner's checkout only (builds `tag:npm:public`); `tools:check-consumer-install`; tag `release/<version>` through the API; publish what the registry lacks.
4. **CI** (`check-and-test.yml`) reports only: affected lint, typecheck, build and test, plus `nx sync:check` and `prettier --check .` over the tree, paper files included.

### What that means for the package

- Release projects are `tag:npm:public`, one fixed group with one version (`node_modules/@zukhruf/nx/release.json:8`; latest is 7.124.2). `feat` is minor, `fix`, `refactor` and `perf` patch, `docs` and `chore` nothing (`MAINTAINERS.md:20`).
- So the scaffold commit, `feat(<name>): …`, publishes the package at once, at the next group minor. The only opt-out is `"private": true`, as eve has. **Do not push a half-built public scaffold.** Push the paper freely, and keep the scaffold unpushed or private until it is ready. A push sends all of main, so an unpushed commit is not held back; `private: true` is the safe hold.
- The paper folder has no package.json, so it is no Nx project and cannot publish. Run 49806498499 (8a8bd009) went green in 1m37s.
- `check-consumer-install` packs every public package and fails the whole group's release on ERESOLVE or a second copy of `ai` or `react` (`tools/src/check-consumer-install.ts:16`). It does not check `@modelcontextprotocol/*`.

### First publish

- No manual publish, tag or scope grant: the `NPM_ACCESS_TOKEN` secret (set 2026-10-07) created trajectory, sandbox, providers, sessions and team from CI alone. team: run started 14:39:07Z, 7.113.0 on npm at 14:43:47Z. npm shows a `0.0.0-stage` entry about 1.5 to 4 minutes before the first version for each; I read it as npm's own staging (unproven).
- `publishConfig.access: public` is needed for a scoped package (all 12 top-level public packages have it, by grep).
- Provenance is automatic: `id-token: write` (`.github/workflows/release.yml:29`) and the repo is public. `npm view @deepagents/team` shows SLSA v1 provenance.
- The token's expiry and exact scope were not readable (unproven). The last 5 Release runs passed; the latest was 2026-12-24.

## 6. Shared checkout

- `git status --short`: empty at start and end. No stash listed. HEAD 70e5dd3e is 1 ahead of origin/main.
- No folder or backlog item other than #10096 claims an MCP server package here.
- The first `nx show project` failed with "Failed to load @zukhruf/nx/dataset"; the next one passed. The installed 0.8.738 does export `./dataset`, so a stale Nx daemon is the likely cause (unproven). An implementer who sees it should retry.

## Leaders

Not a practice or offer survey; no leaders table.

## Conflicts

- Glossary file name: the lib-creator skill (and the brief) says `GLOSSARY.md`; this repo and zukhruf's guide say `CONTEXT.md`. In zukhruf, 3 packages use `GLOSSARY.md` (authentication, database 2026-12-17, errors 2026-12-18) and 62 tracked paths match `CONTEXT.md`, the newest from 2026-12-24. Trusted: `CONTEXT.md`, because the skill itself says "in the doc shape of the repo", and nx.json and the test target name that file. Using `GLOSSARY.md` would need edits to both.
- README order: zukhruf's guide has a fixed order; deepagents siblings use Scope, tasks, Signatures, Underneath, Errors, Same concepts, Why not npm, Who uses what. Trusted: the siblings, because five packages here share it and it holds every part lib-creator asks for.
- ADR body: zukhruf's guide wants a `Decision-makers:` line, `## Considered Options` and `## Confirmation`; the siblings use `## Context`, `## Decision`, `## Alternatives` or `## Considered options`, `## Consequences`. Trusted: the siblings, for the same reason.
- `demo/mcp`: root `package.json:107` still lists it as a workspace; the folder does not exist. Trusted: the disk.

## Not a fit and dead ends

- `packages/eve` and `packages/eve-testing` as template: newer, but private and engine-scoped, no api-report.
- `packages/trajectory` as scaffold template: older, and its build has a CLI split (`build-lib`, `build-cli`). Use it for the paper only.
- `packages/sandbox` as scaffold template: use only for its subpath wiring.
- `.claude/skills/write-docs`: writes the docs site, not package docs. A site page is optional; only agent, context, sandbox and text2sql have one.

## Gaps in Ezz's packages

- deepagents root: stale `demo/mcp` workspace entry — `package.json:107`, folder absent; backlog: none found (searched: `agent-backlog items list --query "mcp"`, first 30 lines).

## Terms

- Parity ledger: `docs/aisdk-parity.md`, a table that says for each concept whether the AI SDK already covers it.
- Gap layer (`scope:gap`): packages that work on any agent engine, so they never import `@deepagents/agent` or eve.
- API report (`etc/*.api.md`): the package's public types printed to a committed file, so an API change shows as a diff.
- Fixed release group: all public packages share one version, like a monorepo-wide `npm version`.
- Provenance: a signed npm record of which CI run built the package.

## Searched

- Read fully: `AGENTS.md`, `nx.json`, `tsconfig.json`, `tsconfig.base.json`, `eslint.config.mjs`, `MAINTAINERS.md`, `.github/workflows/release.yml`, `.husky/{commit-msg,pre-commit,pre-push}`, `packages/team` manifests, README and ADR 0002, `packages/sessions` manifests and ADR 0004, `packages/agent/src/tool.ts`, `tools/src/check-consumer-install.ts`, zukhruf `docs/writing-package-docs.md` and the three release actions' `action.yml`, backlog #10096.
- Read in part: `TEST_PRIMITIVES.md` (lines 1 to 150 of 406), `docs/aisdk-parity.md` (MCP lines, intro, rows C21 to X24), READMEs of trajectory, sandbox and eve, `check-and-test.yml` (lines 1 to 150).
- Searched and absent: docs guide, `GLOSSARY*`, `CONTEXT-MAP*`, root `docs/adr` in `git ls-files` and `ls`; `@modelcontextprotocol/*` and `@hono/mcp` in every package.json outside node_modules; an MCP server row by grepping `mcp`, `mcp server`, `mcp-handler`, `modelcontextprotocol` in `docs/aisdk-parity.md`; `ErrorScope` in all `.ts` under packages, apps and demo (one file).
- Failed: `npm access list packages @deepagents` — E401, no npm login on this machine; fallback: registry times and the Release run log.
- Failed: `eslint --print-config packages/team/README.md` — undefined, so no markdown lint applies there.

## Open

- Does the pre-push or CI fail on a public package whose `etc/*.api.md` is missing? — next probe: `npx nx run @deepagents/<name>:api-report` on the scaffold before the first `api-report:update`.
- Does `^2.6.0` of the MCP server leave a nested 2.4.0? — next probe: `npm install --dry-run --json` in a scratch copy of the manifests.
- Which scope tag, if any, does the package take? A design choice: `scope:gap` fits if it must never import an engine.
