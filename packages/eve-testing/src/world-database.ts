import { ExitError, NodeCommand } from '@zukhruf/process';
import { Postgres, type PostgresDatabase } from '@zukhruf/testing/postgres';

const postgres = new Postgres({ environment: process.env });

/** A Postgres database with world-postgres's schema, as its `bootstrap` CLI makes it. */
export async function worldDatabase(
  signal: AbortSignal,
): Promise<PostgresDatabase> {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await postgres.database({ signal }));
  const name = 'world-postgres bootstrap';
  const bootstrap = await new NodeCommand(
    `import { setupDatabase } from ${JSON.stringify(import.meta.resolve('@workflow/world-postgres/cli'))};
await setupDatabase();`,
    {
      env: { ...process.env, WORKFLOW_POSTGRES_URL: database.connectionString },
      clock: globalThis,
      name,
    },
  ).run({ signal });
  if (bootstrap.exitCode !== 0) throw new ExitError(name, bootstrap);
  resources.move();
  return database;
}
