import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';
import type { PostgresParameter } from '@zukhruf/sql/postgres';
import type { Db } from 'pg-boss';
import { z } from 'zod';

const bossParameters = z.custom<PostgresParameter[]>();

/** pg-boss's `Db` over a transaction of the stores, as `QueryableDb` makes it. */
export function bossDatabase(tx: PostgresDatabaseTransaction): Db {
  return {
    executeSql: async (text, values = []) => ({
      rows: [...(await tx.queryable.query(text, bossParameters.parse(values)))],
    }),
  };
}
