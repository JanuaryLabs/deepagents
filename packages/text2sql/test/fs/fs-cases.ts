import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { Postgres } from '@zukhruf/testing/postgres';
import { Sqlite } from '@zukhruf/testing/sqlite';
import { SqlServer } from '@zukhruf/testing/sqlserver';

import { PostgresFs, SqliteFs } from '@deepagents/text2sql';
import { MssqlFs } from '@deepagents/text2sql/sqlserver';

/** A file system rooted at `/` over a fresh database; disposal closes it, then drops the database. */
export interface OpenFs extends AsyncDisposable {
  readonly fs: SqliteFs | PostgresFs | MssqlFs;
}

export interface FsCase {
  readonly name: string;
  open(): Promise<OpenFs>;
}

const sqlite = new Sqlite();
const postgres = new Postgres({ environment: process.env });
const sqlServer = new SqlServer({ environment: process.env });

export const fsCases: readonly FsCase[] = [
  {
    name: 'SqliteFs',
    async open() {
      const database = await sqlite.database();
      SqliteFs.declaration.apply(database.connection, { rows: 'keep' });
      return {
        fs: new SqliteFs({ database: database.connection, root: '/' }),
        [Symbol.asyncDispose]: () => database.cleanup(),
      };
    },
  },
  {
    name: 'PostgresFs',
    async open() {
      await using stack = new AsyncDisposableStack();
      const database = stack.use(await postgres.database());
      const pool = database.pool();
      await PostgresFs.declaration().apply(new NodePostgresQueryable(pool), {
        rows: 'keep',
      });
      const fs = await PostgresFs.open({ pool, root: '/' });
      const owned = stack.move();
      return { fs, [Symbol.asyncDispose]: () => owned.disposeAsync() };
    },
  },
  {
    name: 'MssqlFs',
    async open() {
      await using stack = new AsyncDisposableStack();
      const database = stack.use(await sqlServer.database());
      const dataSource = stack.use(new SqlServerDataSource(database.config));
      await MssqlFs.declaration().apply(dataSource, { rows: 'keep' });
      const fs = await MssqlFs.open({ queryable: dataSource, root: '/' });
      const owned = stack.move();
      return { fs, [Symbol.asyncDispose]: () => owned.disposeAsync() };
    },
  },
];
