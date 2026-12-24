# The strict lint of @zukhruf/eslint: what it finds here, and what a codemod can clear

**Research date:** 2026-12-24 (`@zukhruf/eslint` 0.8.755)

**Tracking:** backlog #10197.

## Conclusion

- The repo had 3,959 lint errors under `@zukhruf/eslint` 0.8.755 when it was measured on 2026-12-24. `packages/mcp-server` was not measured. Since pass 1 (commit 7110f5d8) it has about 2,655, of which 625 are in `packages/text2sql`.
- Autofix alone leaves 3,577, the same count as the pre-push gate, file by file.
- A codemod before autofix leaves 2,488 errors on the strict scale, plus 68 type errors in 22 files. The strict scale counts `no-explicit-any` and `no-non-null-assertion` as errors; today they are warnings.
- The codemod must run first. Autofix turns `void worker;` into `worker;`, which `no-unused-expressions` then reports 319 times.
- The remainder by project: context 538, agent 453, text2sql 391, genai 236, sandbox 164, eve 144, providers 127, input 107, trajectory 90, evals 79, the rest 159.
- The root lint covers every project, so it stays red until every folder is clean.
- The presets have no project-by-project adoption: `lint:overrides` compares each rule's severity and options, and keeps no list of projects that may lag.
- The counts of the measurement were taken in memory, before any file changed, and fixing one finding can reveal another. Pass 1 is applied since: after it, the tests of agent, context, react-genai, sandbox and eve ran, and the pass had caused three failures, all from one `void`, which is repaired.

## Decisions, in order

| Date       | Decision                                                                                                                                                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-12-24 | 1. The push waits for the lint. The owner: "push later and see if codemod can fix those lint errors quickly and fix the rest agenticly".                                                                                                               |
| 2026-12-24 | 2. `packages/text2sql` is not edited, also not for lint. The owner: "no. let it fail there". Its findings keep the root lint red after all else is clean: 391 is the count after the codemod and autofix; untouched, it has 625 errors before autofix. |

## Plan

1. **Done on 2026-12-25 (commit 7110f5d8), on some 250 files: codemod, then autofix, then Prettier**, on everything except `packages/text2sql` and `packages/mcp-server`. Fix the type errors in the same slice. The script to start from is `codemod2.mjs` in [codemod.md](./codemod.md).
2. **The two rules at warn and the test helpers.** The helper files move with each project in step 3; the two lines go when every project is clean. Delete the two lines in `eslint.config.mjs` that set `no-explicit-any` and `no-non-null-assertion` to warn. Move the 19 helper files out of the `test/` folders, where Node runs every file as a test; the new folder must stay out of `tsconfig.lib` and the published package. The move clears 86 errors (an estimate, not tried).
3. **Agents by project, largest first.** Each project ends with 0 errors in its folder, and its typecheck and tests pass.

The report numbers its passes differently: its passes 1 and 2 are both in step 1 here.

## Traps

- **Guards that lint calls unnecessary.** `noUncheckedIndexedAccess` is off, so `const [entry] = rows` has a type without `undefined`, and lint says that `if (!entry)` is always false. The guard is real: do not delete it. About 445 of the 838 findings of this kind exist only because the flag is off. Turning the flag on raises the type errors from 132 to 1,237 (measured on the first codemod version).
- **`=== false` in the approval code.** Autofix turns `part.approved === false` into `!part.approved`, so a missing value would count as denied. Read all 13 fixes of `no-unnecessary-boolean-literal-compare`.
- **Autofix breaks type narrowing in assertions.** `assert.ok(x?.type === 'a')` becomes `assert.strictEqual(x?.type, 'a')`, which no longer narrows `x`. Autofix alone makes 57 type errors in 14 files.

## Reports

| Report                             | What it answers                                                                                                         | State                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| [measurement.md](./measurement.md) | How many findings are there, by rule and by project, what do autofix and a codemod remove, and what is left for agents? | Holds as of 2026-12-24. It was written before the text2sql ruling (2). |
| [codemod.md](./codemod.md)         | Which scripts made the measurement?                                                                                     | Prototypes, run for measurement only.                                  |
