import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Copy of packages/context/test/root-entry-without-mssql.integration.test.ts
// (strike 2 of the Rule of Three): only the entries differ. Mirror every fix
// in both copies.
//
// mssql is an optional peer that @zukhruf/sql loads at a data source's first
// query (zukhruf sql ADR 0018). The child process resolves `mssql` to a
// package that does not exist, as on a host that never installed it
// (without-mssql/hook.ts). Each scenario is a module in without-mssql/, so
// typecheck and the @zukhruf/nx migrations see the names it imports.
function runWithoutMssql(scenario: string, signal: AbortSignal) {
  return run(
    process.execPath,
    ['--import', './without-mssql/hook.ts', `./without-mssql/${scenario}`],
    { cwd: import.meta.dirname, signal },
  );
}

describe('@deepagents/text2sql on a host without mssql', () => {
  it('loads the root entry', async (t) => {
    await runWithoutMssql('root-entry.ts', t.signal);
  });

  it('loads the ./sqlserver entry', async (t) => {
    await runWithoutMssql('sqlserver-entry.ts', t.signal);
  });

  it('needs mssql at the first query of a SQL Server data source', async (t) => {
    await assert.rejects(runWithoutMssql('first-query.ts', t.signal), {
      stderr: /Cannot find package 'mssql-is-not-installed'/,
    });
  });
});
