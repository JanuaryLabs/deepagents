# Under @zukhruf/eslint 0.8.755, how many lint findings does deepagents have, what does autofix remove, and what can a codemod remove?

Verdict: Now 3,959 errors; autofix leaves 3,577, equal to the gate file by file; a prototype codemod run before autofix leaves 2,488 (two warn rules raised to error) plus 68 type errors. The root lint covers the whole repo, so nothing passes until all is clean: codemod, autofix, then agents by project (context 538, agent 453, text2sql 391, genai 236, sandbox 164, eve 144, providers 127, input 107, trajectory 90, evals 79, rest 159). Agents must not delete guards that lint calls unnecessary: about 445 of 838 appear only because noUncheckedIndexedAccess is off.
Inferred: none

Plan: 1 measure read-only and compare with the gate (ESLint JSON); 2 dry-run autofix; 3 overrides check (source, run); 4 classify the 15 largest rules (rule source, samples); 5 prototype codemod in memory; 6 zukhruf ADRs and #9839, #10032. All answered; packages/mcp-server is excluded.

## The three passes

Scale: "gate scale" keeps no-explicit-any and no-non-null-assertion at warn, as today. "Strict scale" raises them to error, which lint:overrides demands.

| State                                          | Errors, gate scale | Errors, strict scale |
| ---------------------------------------------- | ------------------ | -------------------- |
| Now                                            | 3,959              | 4,082                |
| Autofix only (what the gate ran)               | 3,577              | 3,648                |
| Codemod, then autofix (measured in memory)     | 2,417              | 2,488                |
| The same, and 19 test helpers moved (estimate) | 2,331              | 2,402                |

### Pass 1: codemod, before autofix (clears 1,160 of the 3,577)

Order matters. Autofix turns `void worker;` into `worker;`, which no-unused-expressions then reports: those are the 319 of the gate. None of them is in the code today.

| Rule                                   | After autofix only -> after codemod and autofix | Transform                                                                                                                                                         | Risk                                                                                                                                                                                              |
| -------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| strict-boolean-expressions             | 977 -> 450                                      | `if (x)` to `if (x !== undefined && x !== '')`; `!x` to `x === undefined \|\| x === ''`; `null` only when the type has it; numbers only for `.length` and `.size` | Same truth value. ESLint's own suggestions are not enough: `x != null` lets '' through, `Boolean(x)` loses narrowing. Skipped: 30 numbers that may be NaN, value positions, calls, `assert.ok(x)` |
| no-unused-expressions                  | 319 -> 60                                       | Delete `void worker;` when worker is a `using` declaration                                                                                                        | None: no-unused-vars has ignoreUsingDeclarations and noUnusedLocals is off. The 60 left are mostly ``void this.#sql`...` ``                                                                       |
| no-invalid-void-type                   | 242 -> 29                                       | `const x = Promise.withResolvers<void>()` to `const x: PromiseWithResolvers<void> = Promise.withResolvers()`                                                      | Types only. zukhruf writes it the same way                                                                                                                                                        |
| strict-void-return                     | 125 -> 21                                       | ESLint suggestion suggestAddVoidOp                                                                                                                                | The caller ignores the value. Some sites are also tests/no-sleep, which rewrites them later                                                                                                       |
| use-unknown-in-catch-callback-variable | 31 -> 0                                         | ESLint suggestion: `(error: unknown)`                                                                                                                             | Types only; 9 or so new type errors where the code reads `error.code`                                                                                                                             |
| regexp/no-unused-capturing-group       | 13 -> 0                                         | ESLint suggestion: `(?:...)`                                                                                                                                      | Low                                                                                                                                                                                               |
| node-test/no-import-test-files         | 86 -> 0 (not tried)                             | Move 19 helpers out of `test/` folders and rewrite the imports                                                                                                    | Node runs every file under `test/`. The new folder must stay out of tsconfig.lib and the package                                                                                                  |

For suggestions a script that picks by messageId is enough (104 void, 31 catch, 13 regexp sites applied that way). strict-boolean needs the type checker, so it has its own fixer. Prettier must run after.

### Pass 2: autofix (removes 382 errors net)

- It breaks the types: 57 type errors in 14 files, from 0 before. `assert.ok(x?.type === 'a')` becomes `assert.strictEqual(x?.type, 'a')`, which no longer narrows x. Agents fix them in the same slice, or the gate's typecheck fails.
- Read the 13 no-unnecessary-boolean-literal-compare fixes. `part.approved === false` becomes `!part.approved` in the approval code, so a missing value would count as denied. ADR 0034 records the same trap in packages/ssh.

### Pass 3: agents, by project (strict scale, after passes 1 and 2)

Each row touches its own files, so the rows can run in parallel. Three things cross rows: a change to an exported type of context or sandbox, a shared `present()` helper, and the root eslint.config.mjs (main session only). Add the 68 type errors (22 files, mostly tests) to the rows.

| Project                                | Errors | Source | Test | Files | Largest rules                                                                                                                                                          |
| -------------------------------------- | ------ | ------ | ---- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| packages/context                       | 538    | 112    | 426  | 92    | 103 tests/no-current-date, 89 strict-boolean-expressions, 88 no-unnecessary-condition, 44 node-test/no-import-test-files, 26 no-unused-expressions                     |
| packages/agent                         | 453    | 71     | 382  | 75    | 81 no-unnecessary-condition, 72 strict-boolean-expressions, 52 tests/no-sleep, 46 tests/no-current-date, 35 no-unsafe-assignment                                       |
| packages/text2sql                      | 391    | 252    | 139  | 79    | 108 no-unnecessary-condition, 93 strict-boolean-expressions, 30 no-unused-expressions, 18 no-unsafe-member-access, 17 no-unsafe-return                                 |
| packages/react/genai                   | 236    | 69     | 167  | 52    | 61 no-unnecessary-condition, 30 tests/no-monkey-patch, 30 no-base-to-string, 29 strict-boolean-expressions, 19 tests/no-sleep                                          |
| packages/sandbox                       | 164    | 44     | 120  | 32    | 46 strict-boolean-expressions, 18 no-unnecessary-condition, 18 node-test/no-import-test-files, 13 no-unsafe-assignment, 10 no-unsafe-call                              |
| packages/eve                           | 144    | 42     | 102  | 35    | 35 no-unnecessary-condition, 22 restrict-template-expressions, 19 node-test/no-conditional-assertion, 14 node-test/no-import-test-files, 12 strict-boolean-expressions |
| packages/providers                     | 127    | 21     | 106  | 12    | 21 no-unnecessary-condition, 21 no-unsafe-member-access, 17 no-base-to-string, 13 restrict-template-expressions, 10 strict-boolean-expressions                         |
| packages/react/input                   | 107    | 55     | 52   | 13    | 30 no-unnecessary-condition, 15 strict-boolean-expressions, 12 no-unsafe-assignment, 10 tests/no-monkey-patch, 9 no-invalid-void-type                                  |
| packages/trajectory                    | 90     | 23     | 67   | 18    | 44 strict-boolean-expressions, 27 no-unnecessary-condition, 8 no-unsafe-assignment, 5 no-unsafe-member-access, 2 prefer-nullish-coalescing                             |
| packages/evals                         | 79     | 40     | 39   | 17    | 15 node-test/no-conditional-assertion, 15 no-non-null-assertion, 15 no-unnecessary-condition, 14 strict-boolean-expressions, 5 no-base-to-string                       |
| packages/devtool/host/ui               | 33     | 23     | 10   | 12    | 14 strict-boolean-expressions, 8 no-unnecessary-condition, 4 no-unsafe-assignment, 2 @eslint-react/no-array-index-key, 1 no-unsafe-return                              |
| packages/devtool/history               | 22     | 2      | 20   | 2     | 13 no-unnecessary-condition, 3 tests/no-monkey-patch, 2 node-test/no-conditional-assertion, 2 strict-boolean-expressions, 1 await-thenable                             |
| packages/compaction                    | 17     | 0      | 17   | 1     | 15 no-unnecessary-condition, 1 node-test/require-throws-expectation, 1 no-unsafe-assignment                                                                            |
| packages/team                          | 13     | 12     | 1    | 4     | 6 restrict-template-expressions, 2 prefer-optional-chain, 2 no-unnecessary-condition, 1 no-generated-empty-object-type, 1 strict-boolean-expressions                   |
| demo/zukhruf-group-chat                | 11     | 3      | 8    | 2     | 3 strict-boolean-expressions, 3 node-test/no-conditional-assertion, 3 restrict-template-expressions, 1 tests/no-own-test-timeout, 1 no-unnecessary-condition           |
| .claude/skills                         | 10     | 10     | 0    | 1     | 5 no-unsafe-assignment, 2 no-unsafe-return, 1 strict-void-return, 1 restrict-template-expressions, 1 strict-boolean-expressions                                        |
| packages/devtool/host                  | 8      | 6      | 2    | 2     | 2 no-unnecessary-condition, 2 no-unsafe-assignment, 1 no-base-to-string, 1 no-unsafe-return, 1 tests/no-sleep                                                          |
| packages/sessions                      | 7      | 5      | 2    | 4     | 4 no-unnecessary-condition, 2 restrict-template-expressions, 1 prefer-optional-chain                                                                                   |
| packages/experimental                  | 5      | 2      | 3    | 3     | 2 tests/no-monkey-patch, 1 no-base-to-string, 1 node-test/no-conditional-assertion, 1 no-redundant-type-constituents                                                   |
| packages/react/formatters              | 5      | 5      | 0    | 1     | 5 no-base-to-string                                                                                                                                                    |
| tools/src                              | 4      | 4      | 0    | 1     | 3 no-unsafe-assignment, 1 no-unsafe-return                                                                                                                             |
| demo/zukhruf-self-extending-agent-tree | 3      | 0      | 3    | 1     | 2 strict-boolean-expressions, 1 tests/no-own-test-timeout                                                                                                              |
| packages/elements                      | 3      | 2      | 1    | 3     | 1 node-test/no-conditional-assertion, 1 prefer-nullish-coalescing, 1 zukhruf/no-unnecessary-type-parameters                                                            |
| tools/eslint-rules                     | 3      | 3      | 0    | 1     | 3 no-unnecessary-condition                                                                                                                                             |
| apps/docs                              | 2      | 2      | 0    | 2     | 1 prefer-promise-reject-errors, 1 no-unsafe-argument                                                                                                                   |
| demo/zukhruf-durable-turns             | 2      | 0      | 2    | 1     | 1 tests/no-own-test-timeout, 1 strict-boolean-expressions                                                                                                              |
| demo/zukhruf-dynamic-subagents         | 2      | 0      | 2    | 1     | 1 tests/no-own-test-timeout, 1 strict-boolean-expressions                                                                                                              |
| demo/zukhruf-research-bot              | 2      | 0      | 2    | 1     | 1 tests/no-own-test-timeout, 1 require-array-sort-compare                                                                                                              |
| demo/zukhruf-whatsapp                  | 2      | 0      | 2    | 1     | 1 no-unsafe-return, 1 node-test/no-conditional-assertion                                                                                                               |
| packages/eve-testing                   | 2      | 2      | 0    | 2     | 1 no-unsafe-assignment, 1 no-unnecessary-condition                                                                                                                     |
| demo/zukhruf-schedules                 | 1      | 0      | 1    | 1     | 1 tests/no-own-test-timeout                                                                                                                                            |
| demo/zukhruf-simple                    | 1      | 1      | 0    | 1     | 1 restrict-template-expressions                                                                                                                                        |
| global.d.ts                            | 1      | 1      | 0    | 1     | 1 no-extraneous-class                                                                                                                                                  |

## The 15 largest rules after autofix, classified

| Rule                               | Count       | Class                | Reason                                                                                                      |
| ---------------------------------- | ----------- | -------------------- | ----------------------------------------------------------------------------------------------------------- |
| strict-boolean-expressions         | 977         | b for 527, c for 450 | 255 are "object is always true" (see the trap), 48 are `any`                                                |
| no-unnecessary-condition           | 535         | c                    | A removal is safe only when the type is true; about half are index reads                                    |
| no-unused-expressions              | 319         | b for 259            | Made by autofix                                                                                             |
| no-invalid-void-type               | 242         | b for 213            | withResolvers                                                                                               |
| tests/no-current-date              | 155         | c                    | A constant must sit on the right side of database and file times                                            |
| no-unsafe-assignment               | 146         | c                    | Type the source: JSON.parse, .json(), untyped messages. 94 of the 383 no-unsafe findings sit on a JSON line |
| tests/no-sleep                     | 127         | c                    | Wait on an event or a TestClock                                                                             |
| strict-void-return                 | 125         | b for 104            | Suggestion                                                                                                  |
| no-unsafe-member-access            | 98          | c                    | Goes with the typed source                                                                                  |
| restrict-template-expressions      | 96          | c                    | Missing values printed as text; String() would hide them                                                    |
| node-test/no-conditional-assertion | 90          | c                    | Assertions in branches inside a test                                                                        |
| node-test/no-import-test-files     | 86          | b                    | 19 file moves                                                                                               |
| zukhruf/no-static-method           | 84 warnings | c                    | Design change; a warning does not fail the gate                                                             |
| no-unsafe-return                   | 78          | c                    | Goes with the typed source                                                                                  |
| zukhruf/no-of-suffix               | 74 warnings | c                    | Design change; a warning does not fail the gate                                                             |

no-base-to-string (73) comes next: class c, mostly `String(input)` in fetch stubs.

## The trap: guards that lint calls unnecessary

tsconfig.base.json does not set noUncheckedIndexedAccess, so `const [entry] = rows` has a type without undefined. In packages/text2sql/src/lib/fs/postgres/postgres-fs.ts:234, `if (!entry)` creates the missing parent folder, and lint says that it is always false. An agent that obeys lint deletes it.

With the flag on (in memory), 445 of 838 findings of this kind go away: 253 in shipped code; text2sql 103, agent 81, react 71, trajectory 64, eve 39. Type errors rise from 132 to 1,237 in 203 files (first codemod version), so the flag costs more than it saves for this push. Without the flag, an honest type at the source, such as `rows.at(0)`, satisfies both. This was unproven at the time of the measurement. Commit f3856d9f then proved it on the two file systems of text2sql: it replaced `const [x] = rowsOf(...)` by `const x = rowsOf(...).at(0)` 17 times in postgres-fs.ts and 17 times in mssql-fs.ts. The guards such as `if (!entry)` stay, ESLint reports 0 errors in packages/text2sql/src/lib/fs, and the four type checks of the package pass. zukhruf's init sets the flag in a new repo.

## Findings

| Finding                                                                                                                                                                                                        | Evidence                                                                                                                                              | Proof  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 3,959 errors, 342 warnings on 1,417 files                                                                                                                                                                      | `npx eslint . --format json`, 6 min: lint.json                                                                                                        | probed |
| After --fix-dry-run 3,577 errors and 293 warnings, and the count of every file equals the gate's log; so 3577 already includes autofix                                                                         | lint-fixed.json against .git/git-hooks/nx/terminalOutputs/5759394372947426417                                                                         | probed |
| Snapshot and checkout do not differ, and unbuilt packages do not inflate no-unsafe: 0 "error typed" messages here, 5 in the gate's log                                                                         | text search in both logs                                                                                                                              | probed |
| The codemod plus autofix leave 2,488 errors and 68 type errors                                                                                                                                                 | codemod.mjs, codemod2.mjs, relint.mjs, final.json                                                                                                     | probed |
| The 22 files with type errors have none before the change                                                                                                                                                      | relint.mjs without fix: base14-out.json                                                                                                               | probed |
| The root lint covers every project, because targetDefaults.lint replaces the root's command and its ignore patterns                                                                                            | nx.json command; zukhruf/packages/nx/README.md:594 and the text after it                                                                              | read   |
| lint:overrides fails for one reason: eslint.config.mjs:118 and eslint.config.mjs:119 set two rules to warn. All four configs inherit them. Delete both lines and it passes, since no other weakening is listed | `npx zukhruf-eslint-overrides` over the workspace: 8 lines, only these two rules                                                                      | probed |
| It is more than nine projects: docs, devtool, devtool-ui, tools, trajectory and react-genai fail too                                                                                                           | gate logs, and two runs of the bin                                                                                                                    | probed |
| At error the two rules add 123 findings now (109 non-null, 14 any), 71 after autofix (57 and 14)                                                                                                               | lint.json, final.json                                                                                                                                 | probed |
| The check compares severity and options per rule, so it has no list of projects that may lag                                                                                                                   | node_modules/@zukhruf/eslint/dist/overrides/weakenings.js:9                                                                                           | read   |
| No preset feature takes the strict set project by project. Ezz rejected an opt-in preset, and the rules at warn                                                                                                | zukhruf/packages/eslint/docs/adr/0034-the-presets-take-the-strict-community-sets-as-errors-without-the-rules-of-an-off-list-that-only-gets-shorter.md | read   |
| context-compiler's strictProjects list was its own config, before the rules were in the preset; it then became clean everywhere. elt cleared every finding before CI went green                                | agent-backlog items inspect 9839 and 10032                                                                                                            | read   |

## All rules, before autofix

| Rule                                                      | Errors | Warnings | Autofix | Suggestions | Files | Gate (after autofix) |
| --------------------------------------------------------- | ------ | -------- | ------- | ----------- | ----- | -------------------- |
| @typescript-eslint/strict-boolean-expressions             | 973    | 0        | 0       | 705         | 284   | 977                  |
| @typescript-eslint/no-unnecessary-condition               | 550    | 0        | 0       | 243         | 201   | 535                  |
| @typescript-eslint/no-meaningless-void-operator           | 321    | 0        | 321     | 0           | 33    | 0                    |
| @typescript-eslint/no-invalid-void-type                   | 242    | 0        | 0       | 0           | 68    | 242                  |
| tests/no-current-date                                     | 155    | 0        | 0       | 0           | 23    | 155                  |
| @typescript-eslint/no-unsafe-assignment                   | 146    | 0        | 0       | 0           | 66    | 146                  |
| tests/no-sleep                                            | 127    | 0        | 0       | 0           | 48    | 127                  |
| @typescript-eslint/strict-void-return                     | 125    | 0        | 0       | 105         | 51    | 125                  |
| @typescript-eslint/no-non-null-assertion                  | 0      | 109      | 0       | 48          | 31    | 57                   |
| @typescript-eslint/no-unsafe-member-access                | 97     | 0        | 0       | 0           | 29    | 98                   |
| node-test/prefer-equality-assertion                       | 95     | 0        | 94      | 0           | 36    | 1                    |
| @typescript-eslint/restrict-template-expressions          | 92     | 0        | 0       | 0           | 55    | 96                   |
| node-test/no-conditional-assertion                        | 90     | 0        | 0       | 0           | 41    | 90                   |
| node-test/no-import-test-files                            | 86     | 0        | 0       | 0           | 58    | 86                   |
| zukhruf/no-static-method                                  | 0      | 84       | 0       | 0           | 41    | 84                   |
| @typescript-eslint/no-unsafe-return                       | 77     | 0        | 0       | 0           | 46    | 78                   |
| zukhruf/no-of-suffix                                      | 0      | 74       | 0       | 0           | 64    | 74                   |
| @typescript-eslint/no-base-to-string                      | 74     | 0        | 0       | 0           | 24    | 73                   |
| node-test/prefer-strict-assert                            | 65     | 0        | 65      | 0           | 11    | 0                    |
| @typescript-eslint/no-unused-vars                         | 0      | 61       | 0       | 7           | 31    | 64                   |
| node-test/no-compound-assertion                           | 58     | 0        | 37      | 0           | 39    | 21                   |
| tests/no-monkey-patch                                     | 58     | 0        | 0       | 0           | 25    | 58                   |
| @typescript-eslint/no-unnecessary-type-assertion          | 52     | 0        | 52      | 0           | 14    | 0                    |
| @typescript-eslint/no-unsafe-argument                     | 40     | 0        | 0       | 0           | 21    | 41                   |
| node-test/consistent-assert-style                         | 40     | 0        | 40      | 0           | 5     | 0                    |
| @typescript-eslint/unbound-method                         | 37     | 0        | 0       | 0           | 19    | 0                    |
| @typescript-eslint/prefer-nullish-coalescing              | 35     | 0        | 0       | 35          | 24    | 35                   |
| @typescript-eslint/prefer-optional-chain                  | 32     | 0        | 1       | 31          | 22    | 27                   |
| @typescript-eslint/use-unknown-in-catch-callback-variable | 31     | 0        | 0       | 31          | 14    | 31                   |
| @typescript-eslint/no-unsafe-call                         | 22     | 0        | 0       | 0           | 10    | 26                   |
| @typescript-eslint/no-confusing-void-expression           | 17     | 0        | 6       | 0           | 7     | 11                   |
| @typescript-eslint/no-unnecessary-type-arguments          | 16     | 0        | 16      | 0           | 9     | 0                    |
| @typescript-eslint/await-thenable                         | 15     | 0        | 0       | 11          | 8     | 15                   |
| regexp/use-ignore-case                                    | 15     | 0        | 15      | 0           | 15    | 0                    |
| @typescript-eslint/no-explicit-any                        | 0      | 14       | 0       | 14          | 8     | 14                   |
| regexp/no-unused-capturing-group                          | 13     | 0        | 0       | 13          | 8     | 13                   |
| @typescript-eslint/prefer-promise-reject-errors           | 13     | 0        | 0       | 0           | 10    | 13                   |
| @typescript-eslint/no-unnecessary-boolean-literal-compare | 13     | 0        | 13      | 0           | 10    | 0                    |
| regexp/no-super-linear-backtracking                       | 11     | 0        | 0       | 0           | 6     | 9                    |
| node-test/no-incorrect-deep-equal                         | 10     | 0        | 10      | 0           | 3     | 0                    |
| node-test/no-useless-assertion                            | 10     | 0        | 0       | 0           | 5     | 10                   |
| regexp/prefer-w                                           | 8      | 0        | 8       | 0           | 7     | 0                    |
| @eslint-react/no-array-index-key                          | 8      | 0        | 0       | 0           | 4     | 8                    |
| tests/no-own-test-timeout                                 | 7      | 0        | 0       | 0           | 7     | 7                    |
| @typescript-eslint/no-generated-empty-object-type         | 6      | 0        | 0       | 0           | 3     | 6                    |
| @typescript-eslint/no-redundant-type-constituents         | 5      | 0        | 0       | 0           | 5     | 5                    |
| node-test/require-throws-expectation                      | 5      | 0        | 0       | 0           | 4     | 5                    |
| @typescript-eslint/restrict-plus-operands                 | 5      | 0        | 0       | 0           | 2     | 5                    |
| @typescript-eslint/no-unnecessary-type-conversion         | 5      | 0        | 0       | 5           | 4     | 5                    |
| @typescript-eslint/no-extraneous-class                    | 4      | 0        | 0       | 0           | 4     | 4                    |
| @typescript-eslint/no-dynamic-delete                      | 4      | 0        | 0       | 0           | 2     | 4                    |
| regexp/optimal-quantifier-concatenation                   | 4      | 0        | 4       | 0           | 3     | 0                    |
| node-test/no-async-describe                               | 4      | 0        | 0       | 0           | 4     | 4                    |
| @typescript-eslint/no-duplicate-type-constituents         | 3      | 0        | 3       | 0           | 2     | 0                    |
| node-test/prefer-assert-throws                            | 3      | 0        | 0       | 0           | 2     | 3                    |
| zukhruf/no-unnecessary-type-parameters                    | 3      | 0        | 0       | 3           | 3     | 3                    |
| regexp/no-dupe-disjunctions                               | 3      | 0        | 0       | 2           | 2     | 3                    |
| @eslint-react/jsx-no-children-prop                        | 3      | 0        | 0       | 0           | 2     | 3                    |
| @typescript-eslint/require-array-sort-compare             | 2      | 0        | 0       | 0           | 2     | 2                    |
| node-test/no-duplicate-assertions                         | 2      | 0        | 0       | 0           | 2     | 2                    |
| node-test/no-export                                       | 2      | 0        | 0       | 0           | 2     | 2                    |
| node-test/no-assert-throws-multiple-statements            | 2      | 0        | 0       | 0           | 2     | 2                    |
| @eslint-react/exhaustive-deps                             | 2      | 0        | 0       | 2           | 2     | 2                    |
| @eslint-react/no-children-to-array                        | 2      | 0        | 0       | 0           | 2     | 2                    |
| regexp/no-dupe-characters-character-class                 | 2      | 0        | 2       | 0           | 1     | 0                    |
| regexp/strict                                             | 2      | 0        | 2       | 0           | 1     | 0                    |
| import-x/extensions                                       | 1      | 0        | 1       | 0           | 1     | 0                    |
| @typescript-eslint/no-unsafe-class-instance-assignment    | 1      | 0        | 0       | 0           | 1     | 1                    |
| regexp/match-any                                          | 1      | 0        | 1       | 0           | 1     | 0                    |
| node-test/no-async-fn-without-await                       | 1      | 0        | 0       | 1           | 1     | 1                    |
| regexp/no-useless-flag                                    | 1      | 0        | 1       | 0           | 1     | 0                    |
| @typescript-eslint/no-unnecessary-template-expression     | 1      | 0        | 1       | 0           | 1     | 0                    |
| @typescript-eslint/no-useless-constructor                 | 1      | 0        | 0       | 1           | 1     | 1                    |
| regexp/no-trivially-nested-assertion                      | 1      | 0        | 1       | 0           | 1     | 0                    |
| regexp/prefer-d                                           | 1      | 0        | 1       | 0           | 1     | 0                    |
| zukhruf/no-mssql                                          | 1      | 0        | 0       | 0           | 1     | 1                    |

The gate also has no-unused-expressions 319, and 38 rows that my log parser could not name, 37 of them unbound-method.

## By project, before autofix (gate scale)

| Project                                | Errors | Source | Test | Files | Largest rules                                                                                                                           |
| -------------------------------------- | ------ | ------ | ---- | ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| packages/agent                         | 924    | 101    | 823  | 91    | no-meaningless-void-operator 254, no-invalid-void-type 138, strict-boolean-expressions 104, no-unnecessary-condition 84                 |
| packages/context                       | 752    | 213    | 539  | 106   | strict-boolean-expressions 188, tests/no-current-date 103, no-unnecessary-condition 90, node-test/prefer-strict-assert 49               |
| packages/text2sql                      | 625    | 415    | 210  | 110   | strict-boolean-expressions 261, no-unnecessary-condition 109, no-meaningless-void-operator 30, node-test/prefer-equality-assertion 21   |
| packages/react/genai                   | 373    | 124    | 249  | 63    | strict-boolean-expressions 82, no-unnecessary-condition 61, strict-void-return 43, no-invalid-void-type 38                              |
| packages/providers                     | 244    | 44     | 200  | 12    | no-invalid-void-type 30, strict-boolean-expressions 29, no-unsafe-assignment 22, no-unnecessary-condition 21                            |
| packages/sandbox                       | 228    | 76     | 152  | 42    | strict-boolean-expressions 73, no-unnecessary-condition 22, node-test/no-import-test-files 18, node-test/prefer-strict-assert 16        |
| packages/eve                           | 173    | 51     | 122  | 36    | no-unnecessary-condition 40, restrict-template-expressions 22, node-test/no-conditional-assertion 19, node-test/no-import-test-files 14 |
| packages/trajectory                    | 141    | 58     | 83   | 20    | strict-boolean-expressions 81, no-unnecessary-condition 29, no-unsafe-assignment 8, node-test/no-compound-assertion 5                   |
| packages/react/input                   | 135    | 70     | 65   | 15    | no-unnecessary-condition 30, strict-boolean-expressions 28, no-unsafe-assignment 12, no-invalid-void-type 10                            |
| packages/evals                         | 111    | 72     | 39   | 19    | no-unnecessary-type-assertion 26, strict-boolean-expressions 23, node-test/no-conditional-assertion 15, no-unnecessary-condition 15     |
| packages/devtool/host/ui               | 80     | 69     | 11   | 17    | strict-boolean-expressions 59, no-unnecessary-condition 8, no-unsafe-assignment 4, @eslint-react/no-array-index-key 2                   |
| packages/devtool/host                  | 24     | 6      | 18   | 3     | node-test/consistent-assert-style 14, strict-boolean-expressions 3, no-unnecessary-condition 2, no-unsafe-assignment 2                  |
| packages/devtool/history               | 22     | 2      | 20   | 2     | no-unnecessary-condition 13, tests/no-monkey-patch 3, node-test/no-conditional-assertion 2, strict-boolean-expressions 2                |
| .claude/skills                         | 19     | 19     | 0    | 1     | strict-boolean-expressions 9, no-unsafe-assignment 5, no-unsafe-return 2, strict-void-return 1                                          |
| packages/compaction                    | 19     | 1      | 18   | 2     | no-unnecessary-condition 15, node-test/require-throws-expectation 1, no-unsafe-assignment 1, no-invalid-void-type 1                     |
| packages/team                          | 17     | 16     | 1    | 6     | restrict-template-expressions 6, strict-boolean-expressions 3, prefer-optional-chain 2, no-unnecessary-condition 2                      |
| demo/zukhruf-group-chat                | 11     | 3      | 8    | 2     | strict-boolean-expressions 3, node-test/no-conditional-assertion 3, restrict-template-expressions 3, tests/no-own-test-timeout 1        |
| packages/react/formatters              | 9      | 9      | 0    | 2     | no-base-to-string 5, regexp/no-unused-capturing-group 4                                                                                 |
| packages/sessions                      | 8      | 6      | 2    | 4     | no-unnecessary-condition 4, restrict-template-expressions 2, strict-boolean-expressions 1, prefer-optional-chain 1                      |
| packages/elements                      | 6      | 5      | 1    | 4     | strict-boolean-expressions 2, node-test/no-conditional-assertion 1, regexp/no-useless-flag 1, prefer-nullish-coalescing 1               |
| apps/docs                              | 5      | 5      | 0    | 3     | strict-boolean-expressions 2, prefer-promise-reject-errors 1, no-unsafe-argument 1, import-x/extensions 1                               |
| packages/experimental                  | 5      | 2      | 3    | 3     | tests/no-monkey-patch 2, no-base-to-string 1, node-test/no-conditional-assertion 1, no-redundant-type-constituents 1                    |
| tools/src                              | 5      | 5      | 0    | 1     | no-unsafe-assignment 3, no-unsafe-return 1, strict-boolean-expressions 1                                                                |
| demo/zukhruf-whatsapp                  | 4      | 2      | 2    | 3     | no-unnecessary-type-arguments 1, no-invalid-void-type 1, no-unsafe-return 1, node-test/no-conditional-assertion 1                       |
| tools/eslint-rules                     | 4      | 4      | 0    | 1     | no-unnecessary-condition 3, strict-boolean-expressions 1                                                                                |
| demo/zukhruf-self-extending-agent-tree | 3      | 0      | 3    | 1     | strict-boolean-expressions 2, tests/no-own-test-timeout 1                                                                               |
| demo/zukhruf-durable-turns             | 2      | 0      | 2    | 1     | tests/no-own-test-timeout 1, strict-boolean-expressions 1                                                                               |
| demo/zukhruf-dynamic-subagents         | 2      | 0      | 2    | 1     | tests/no-own-test-timeout 1, strict-boolean-expressions 1                                                                               |
| demo/zukhruf-research-bot              | 2      | 0      | 2    | 1     | tests/no-own-test-timeout 1, require-array-sort-compare 1                                                                               |
| demo/zukhruf-simple                    | 2      | 2      | 0    | 1     | restrict-template-expressions 1, no-invalid-void-type 1                                                                                 |
| packages/eve-testing                   | 2      | 2      | 0    | 2     | no-unsafe-assignment 1, no-unnecessary-condition 1                                                                                      |
| demo/zukhruf-schedules                 | 1      | 0      | 1    | 1     | tests/no-own-test-timeout 1                                                                                                             |
| global.d.ts                            | 1      | 1      | 0    | 1     | no-extraneous-class 1                                                                                                                   |

By file kind: test 2,556, source 1,261, scripts and evals 82, demos and apps 32, tools 28.

The 20 files with the most errors:

- 112 packages/agent/src/runtime/runtime.integration.test.ts
- 88 packages/agent/src/plugins/conversation-scheduling/scheduling.integration.test.ts
- 83 packages/context/test/sqlite/stream-chunks.test.ts
- 80 packages/agent/src/queue/pg-boss.turn-queue.contract.test.ts
- 78 packages/agent/src/control-plane/agent-control-plane.integration.test.ts
- 77 packages/providers/test/claude-accounts.integration.test.ts
- 59 packages/context/test/openai-traces.test.ts
- 50 packages/agent/src/runtime/compaction.integration.test.ts
- 47 packages/providers/test/codex.integration.test.ts
- 45 packages/context/src/lib/fragments/domain.ts
- 44 packages/react/input/src/lib/tiptap/ComposerTiptapDomain.ts
- 42 packages/react/input/src/lib/Composer.test.tsx
- 41 packages/providers/test/codex-accounts.integration.test.ts
- 37 packages/context/test/store-contract/context-store.test.ts
- 37 packages/react/genai/src/lib/chat/stop-cancel.test.tsx
- 36 packages/text2sql/src/lib/fs/mssql/mssql-fs.ts
- 36 packages/text2sql/src/lib/fs/postgres/postgres-fs.ts
- 35 packages/agent/src/runtime/sandbox-idle-stop.docker.integration.test.ts
- 35 packages/providers/test/claude.integration.test.ts
- 35 packages/react/genai/test/chat.integration.test.ts

## Order that unblocks the push soonest

1. Main session: run the codemod, then autofix, then Prettier; fix the type errors; delete the two warn lines; commit.
2. Move the 19 test helpers.
3. Agents by project in parallel, the eight largest first; each ends with 0 errors in its folder, typecheck and tests.
4. Push once all are clean. The hook takes the newest @zukhruf first, so a new rule can add findings on the day.

A shortcut exists but the owner has not chosen it: ESLint's bulk suppressions (eslint-suppressions.json) let old findings pass and fail new ones. ADR 0031 records a probe of it and that it was not selected; ADR 0034 repeats that.

## Leaders

Not surveyed: the question is a measurement.

## Conflicts

- "Nine projects fail lint:overrides": #10197 says nine; the gate logs and the bin say more. Trusted: the bin, because it ran on the whole workspace.

## Not a fit and dead ends

- ESLint's strict-boolean suggestions - change behaviour for '' or lose narrowing (2026-12-24)
- Codemod of `assert.ok(x)` for a string - the first version did it; autofix split it into notStrictEqual calls that do not narrow, and type errors went to 132 (2026-12-24)
- noUncheckedIndexedAccess in this push - about 1,100 more type errors (2026-12-24)

## Gaps in Ezz's packages

- none verified here

## Terms

- Codemod: a script that edits code by its syntax tree.
- Autofix and suggestion: ESLint applies an autofix with --fix; a suggestion must be picked by a person or a script.
- Narrowing: after a check, TypeScript knows a smaller type, for example without undefined.
- noUncheckedIndexedAccess: a compiler flag that adds undefined to the type of `rows[0]`.

## What makes the count unreliable

- The codemod remainder was linted one file at a time, with the other files as they are on disk. A changed export type could add findings elsewhere.
- Fixing one finding can reveal another, as autofix did with 319. Expect the agents to meet somewhat more than 2,488.
- The remainder merges two codemod versions: 518 files with the first, 93 with the corrected one.
- No tests ran on the changed copies.
- The 445 were matched by line and column between two runs.

## Searched

- Read fully: eslint.config.mjs, tsconfig.base.json, .husky/pre-push.ts, dist/overrides/weakenings.js, ADR 0034 up to its last table
- Read in part: @zukhruf/eslint README, ADR 0021 (first lines), ADR 0031 (up to Consequences), @zukhruf/nx README, #9839, rule sources of no-invalid-void-type, strict-void-return, no-conditional-assertion, prefer-equality-assertion
- Searched and absent: a project-by-project adoption in zukhruf, with strictProjects, suppressions, bulk and "project by project" in packages/eslint README and docs and packages/nx README; only ADR 0031 and 0034 mention suppressions
- Failed: the first flag run stopped on a wrong path in my file list; fallback: list corrected and run again

## Open

- Does `rows.at(0)` clear the index guards with no new type error? - answered: yes for the two file systems of text2sql, by hand and not by the codemod (commit f3856d9f). Still open: should codemod2.mjs do it for `const [x] = ` in other packages?
- Do the tests pass on the codemod output? - next probe: apply it to one package and run its tests

Scripts and data: the measurement's scratch folder, which is not in the repo; the scripts are copied in [codemod.md](./codemod.md) (codemod2.mjs is the version to use; diffs are in out-cm, out-cm2 and out-sample).
