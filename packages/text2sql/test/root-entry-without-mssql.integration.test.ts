import { notInstalled } from '@zukhruf/testing/preload';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { describe, it } from 'node:test';

// Copy of packages/context/test/root-entry-without-mssql.integration.test.ts
// (strike 2 of the Rule of Three, #8919): only the entries differ. Mirror
// every fix in both copies.
//
// mssql is an optional peer of @zukhruf/sql. Each test imports one specifier
// in a child process where `mssql` and its subpaths fail to resolve as on a
// host that never installed it (`notInstalled` of @zukhruf/testing/preload).
function importWithoutMssql(
  specifier: string,
  signal: AbortSignal,
): Promise<void> {
  const { promise, resolve, reject }: PromiseWithResolvers<void> =
    Promise.withResolvers();
  execFile(
    process.execPath,
    [
      '--import',
      notInstalled('mssql'),
      '--input-type=module',
      '--eval',
      `await import('${specifier}');`,
    ],
    { cwd: import.meta.dirname, signal },
    (error, _stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr }));
      else resolve();
    },
  );
  return promise;
}

describe('@deepagents/text2sql on a host without mssql', () => {
  it('loads the root entry', async (t) => {
    await importWithoutMssql('@deepagents/text2sql', t.signal);
  });

  it('loads the ./sqlserver entry', async (t) => {
    await importWithoutMssql('@deepagents/text2sql/sqlserver', t.signal);
  });

  // The control: without it, the tests above would pass if the preload were
  // not active. That @zukhruf/sql loads mssql only at a data source's first
  // query is @zukhruf/sql's own claim, tested in zukhruf
  // packages/sql/src/mssql/driver-load.test.ts.
  it('the child cannot resolve mssql, so the entries above loaded without it', async (t) => {
    await assert.rejects(importWithoutMssql('mssql', t.signal), {
      stderr: /Error: Cannot find package 'mssql' imported from /,
    });
  });
});
