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
// package that does not exist, as on a host that never installed it.
function runWithoutMssql(code: string, signal: AbortSignal) {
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
${code}
`,
    ],
    { cwd: import.meta.dirname, signal },
  );
}

describe('@deepagents/text2sql on a host without mssql', () => {
  it('loads the root entry', async (t) => {
    await runWithoutMssql(`await import('@deepagents/text2sql');`, t.signal);
  });

  it('loads the ./sqlserver entry', async (t) => {
    await runWithoutMssql(
      `await import('@deepagents/text2sql/sqlserver');`,
      t.signal,
    );
  });

  it('needs mssql at the first query of a SQL Server data source', async (t) => {
    await assert.rejects(
      runWithoutMssql(
        `
const { SqlServerDataSource } = await import('@zukhruf/sql/sqlserver');
await using source = new SqlServerDataSource({ server: 'localhost' });
await source.query('SELECT 1', {});
`,
        t.signal,
      ),
      { stderr: /Cannot find package 'mssql-is-not-installed'/ },
    );
  });
});
