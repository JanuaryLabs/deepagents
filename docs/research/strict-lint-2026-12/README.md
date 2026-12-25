# The strict lint of @zukhruf/eslint: what it finds here, and what a codemod can clear

**Research date:** 2026-12-24 (`@zukhruf/eslint` 0.8.755)

**Tracking:** backlog #10197.

## Conclusion

- **Now (2026-12-25, after the text2sql lint work under #10197: the mechanical pass 3788a235, then the slices):** ESLint on `packages/text2sql` gives 0 errors and 30 warnings. ESLint ran again after the build and still gives 0 errors. The package's tests ran on 2026-12-25 on the committed work (HEAD dabb6a04; commits 3788a235, f3856d9f, a0fca8f0, 22ea565b, c04e788b), through `npx nx run @deepagents/text2sql:test`: 45 test files, 951 tests, 0 failures, 16 skipped. They ran in six groups of at most eight files, because the host was short of memory. The 16 skipped tests are the BigQuery cases of `sql-policy.integration.test.ts`. They skip when no BigQuery test database is available, as before this work. The whole repo passes the strict lint since then: on 2026-12-25 at 14:11 (+03) the push of commit 68ea0249 to `origin/main` passed the pre-push gate. Its Build step ran the `lint`, `build`, `typecheck` and `api-report` targets of all 36 projects (169 tasks) on a snapshot of that commit. This proves the lint for `@zukhruf/eslint` 0.8.767 only, because that push skipped the bump to 0.8.788.
- **Before that work (2026-12-25 05:32, `NODE_OPTIONS=--max-old-space-size=12288 npx eslint .` at b9db23b2, `@zukhruf/eslint` 0.8.767):** 658 errors in 1,456 files, all of them in `packages/text2sql`, which was not edited then (decision 2). Every other folder had 0, `packages/mcp-server` included. The 110 warnings: 80 outside `packages/text2sql` (`zukhruf/no-static-method` 50, `zukhruf/no-of-suffix` 25, `no-unused-vars` 5) and 30 inside it (13, 4 and 13).
- Stage one of the warning redesigns (backlog #8841 and #10432; commits a8500de3, 26630f20, e0319142, 90197b97, fa9f45f8, b3ba89f9, 30d18978, 7d867853, 9efc8d89, 57ad3281, 9ea96d94) cleared 103 of the 183 warnings outside `packages/text2sql`, with no export change. The 80 that are left are exported names (stage two, with a codemod), the store statics of #9065, and rows that a design paper replaces.
- Before stage one (2026-12-25, `npx eslint .` at 952f22f4, 0.8.755), the errors were the same 658, all in `packages/text2sql`, and there were 213 warnings: `zukhruf/no-static-method` 82, `zukhruf/no-of-suffix` 73, `no-unused-vars` 58.
- The repo had 3,959 lint errors when it was measured on 2026-12-24, without `packages/mcp-server`. Pass 1 (commit 7110f5d8) left about 2,655, of which 625 were in `packages/text2sql`; that folder's later 658 included the two rules that pass 2 raised from warn to error.
- Autofix alone leaves 3,577, the same count as the pre-push gate, file by file.
- A codemod before autofix leaves 2,488 errors on the strict scale, plus 68 type errors in 22 files. The strict scale counts `no-explicit-any` and `no-non-null-assertion` as errors. They were warnings until pass 2 (commit 89bec4dd, 2026-12-25); since then the plain lint is the strict scale.
- The codemod must run first. Autofix turns `void worker;` into `worker;`, which `no-unused-expressions` then reports 319 times.
- The remainder by project that the measurement predicted for pass 3 (2026-12-24): context 538, agent 453, text2sql 391, genai 236, sandbox 164, eve 144, providers 127, input 107, trajectory 90, evals 79, the rest 159. Since 2026-12-25 each of them is at 0; text2sql was the last (decision 4).
- The root lint covers every project, so one folder with errors makes it red. `packages/text2sql` was the last such folder. Since the lint work of 2026-12-25 it has 0 errors, and the root lint and the pre-push gate pass (commit 68ea0249).
- The presets have no project-by-project adoption: `lint:overrides` compares each rule's severity and options, and keeps no list of projects that may lag.
- The counts of the measurement were taken in memory, before any file changed, and fixing one finding can reveal another. Pass 1 is applied since: after it, the tests of agent, context, react-genai, sandbox and eve ran, and the pass had caused three failures, all from one `void`, which is repaired.

## Decisions, in order

| Date       | Decision                                                                                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-12-24 | 1. The push waits for the lint. The owner: "push later and see if codemod can fix those lint errors quickly and fix the rest agenticly".                                                                                                               |
| 2026-12-24 | 2. `packages/text2sql` is not edited, also not for lint. The owner: "no. let it fail there". Its findings keep the root lint red after all else is clean: 391 is the count after the codemod and autofix; untouched, it has 625 errors before autofix. |
| 2026-12-25 | 3. No test target runs between the slices: one final graph runs them all after the last one. The owner: "Keep tests to the end."                                                                                                                       |
| 2026-12-25 | 4. Reverses decision 2 for the strict lint. The owner: "Fix text2sql lint", because the agent guard refuses a push past those errors. Same method as the other packages: no change of behaviour, no `eslint-disable`, tests at the end (#10197).       |

## Plan

1. **Done on 2026-12-25 (commit 7110f5d8), on some 250 files: codemod, then autofix, then Prettier**, on everything except `packages/text2sql` and `packages/mcp-server`. Fix the type errors in the same slice. The script to start from is `codemod2.mjs` in [codemod.md](./codemod.md).
2. **Done on 2026-12-25 (commit 89bec4dd): the two rules at warn.** The two lines in `eslint.config.mjs` that set `no-explicit-any` and `no-non-null-assertion` to warn are gone. The test helpers moved with their projects in step 3, out of `test/`, where Node runs every file as a test, to `src/testing/*.fixture.ts`, which `tsconfig.lib` leaves out of the build. The helpers of `packages/text2sql` moved later, in the text2sql lint work of 2026-12-25, to `packages/text2sql/src/testing/*.fixture.ts`. Its `tsconfig.lib.json` excludes `src/**/*.fixture.ts`, and its `tsconfig.spec.json` includes them.
3. **Done on 2026-12-25, lint and test run: agents by project.** Each scope below was committed with 0 errors at its last commit, on static gates only: ESLint, the type check without emit, and Prettier. The final test graph (decision 3) ran on 2026-12-25 at HEAD 32b74e58, which holds all these commits: `npx nx run-many -t test --parallel=1 --exclude=@deepagents/text2sql`. Every project in it passed except four, and #10197 records a cause outside this work for each: agent (1 test, which needs `/usr/bin/bwrap`), sandbox (33: 31 Daytona 401 errors and 2 microsandbox tests, #8808), providers (4: #9373 and a cancel race) and eve (5: its builds were killed for memory). No run had all 79 eve tests green, but each one passed in at least one run. #10197 is the record of the full results.

| Scope                                                                                                                    | Commits            |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| trajectory                                                                                                               | 71a26c62           |
| providers                                                                                                                | 550618f6           |
| eve, eve-testing                                                                                                         | 30a15b29           |
| sandbox                                                                                                                  | 6d66bda5           |
| react/input, react/formatters                                                                                            | a60c144f, ad89098a |
| agent                                                                                                                    | 925e8183, a3af686e |
| evals                                                                                                                    | 9c214842, 066bf09b |
| context                                                                                                                  | 8c12c273, 952f22f4 |
| react/genai                                                                                                              | 50fb0159           |
| the rest: devtool, team, sessions, experimental, elements, compaction, the demos, `tools`, `.claude/skills`, `apps/docs` | 2e3c8484           |

The report numbers its passes differently: its passes 1 and 2 are both in step 1 here.

## Traps

- **Guards that lint calls unnecessary.** `noUncheckedIndexedAccess` is off, so `const [entry] = rows` has a type without `undefined`, and lint says that `if (!entry)` is always false. The guard is real: do not delete it. About 445 of the 838 findings of this kind exist only because the flag is off. Turning the flag on raises the type errors from 132 to 1,237 (measured on the first codemod version).
- **`=== false` in the approval code.** Autofix turns `part.approved === false` into `!part.approved`, so a missing value would count as denied. Read all 13 fixes of `no-unnecessary-boolean-literal-compare`.
- **Autofix breaks type narrowing in assertions.** `assert.ok(x?.type === 'a')` becomes `assert.strictEqual(x?.type, 'a')`, which no longer narrows `x`. Autofix alone makes 57 type errors in 14 files.
- **`if (n)` on a number is not `n > 0`.** It is also true for a negative number and false for NaN: the sandbox slice first changed what a negative `commandTimeout` means.
- **A checking read on a queue makes a poison row.** One malformed row of the embedded turn outbox then blocked every drain and every reopen; check at the write instead.
- **A statement prepared once dies on a reopened database.** The SQLite stores prepare through `node:sqlite`'s tag store on each call.
- **A test split to dodge a time limit proves less.** The 20-round residency test is one test again.
- **A limit moved into a script is the same limit.** Six demos had moved their 600 s from the test option into `scripts.test`; that script is gone, and the inferred target gives 300 s.
- **A rule satisfied by a form it does not see is still a finding.** `Array.from(list.entries(), …)` hides an index key from `no-array-index-key` at eight places (zukhruf #10385).

## Reports

| Report                             | What it answers                                                                                                         | State                                                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [measurement.md](./measurement.md) | How many findings are there, by rule and by project, what do autofix and a codemod remove, and what is left for agents? | Holds as of 2026-12-24, before any pass. It was written before the text2sql ruling (2). |
| [codemod.md](./codemod.md)         | Which scripts made the measurement?                                                                                     | Prototypes, run for measurement only.                                                   |
