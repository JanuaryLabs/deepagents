import type { SqlServerQueryable } from '@zukhruf/sql/sqlserver';
import { z } from 'zod';

const lockStatus = z.object({ status: z.number() });

/**
 * Runs schema DDL while holding an application lock keyed by the schema, so
 * openers that race on the same schema run their DDL one at a time.
 * `IF OBJECT_ID(...) IS NULL` checks are not atomic across sessions: without
 * the lock, concurrent openers deadlock or fail to create the schema.
 *
 * The lock lives in a transaction on its own connection, and `run` sends its
 * batches through the queryable's other connections, because full-text DDL
 * cannot run inside a user transaction. The transaction ends however `run`
 * ends, so the lock never outlives the open. The queryable needs two
 * connections.
 */
export async function withSqlServerSchemaLock(
  queryable: SqlServerQueryable,
  schema: string,
  run: () => Promise<unknown>,
): Promise<void> {
  await queryable.transaction(async (holder) => {
    const [{ status }] = z.tuple([lockStatus]).parse(
      await holder.query(
        `
      DECLARE @status int;
      EXEC @status = sp_getapplock @Resource = @resource, @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = -1;
      SELECT @status AS status;
    `,
        { resource: `deepagents:schema-ddl:${schema}` },
      ),
    );
    if (status < 0) {
      throw new Error(
        `Could not lock the DDL of schema "${schema}": sp_getapplock returned ${status}.`,
      );
    }
    await run();
  });
}
