import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Copy of packages/context/test/root-entry-without-mssql.integration.test.ts
// (strike 2 of the Rule of Three): only the entries differ. Mirror every fix
// in both copies.
//
// mssql is an optional peer that only the ./sqlserver subpath loads. The
// child process resolves `mssql` to a package that does not exist, as on a
// host that never installed it.
function importWithoutMssql(entry: string, signal: AbortSignal) {
  return run(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
import { registerHooks } from 'node:module';
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(specifier === 'mssql' ? 'mssql-is-not-installed' : specifier, context),
});
await import('${entry}');
`,
    ],
    { cwd: import.meta.dirname, signal },
  );
}

describe('@deepagents/text2sql on a host without mssql', () => {
  it('loads the root entry', async (t) => {
    await importWithoutMssql('@deepagents/text2sql', t.signal);
  });

  it('needs mssql for the ./sqlserver entry', async (t) => {
    await assert.rejects(
      importWithoutMssql('@deepagents/text2sql/sqlserver', t.signal),
      { stderr: /Cannot find package 'mssql-is-not-installed'/ },
    );
  });
});
