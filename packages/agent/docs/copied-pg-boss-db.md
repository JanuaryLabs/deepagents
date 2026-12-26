# Copied: the pg-boss `Db` over a transaction of the stores

pg-boss runs the statements of one call on the `Db` that the caller passes. Two
places pass one over a `PostgresDatabaseTransaction` of @zukhruf/database, so
that a job commits with the rows of the stores. Under the Rule of Three the two
copies stay until a third place needs the code (backlog item #11489). Until
then, mirror every fix in both copies and name both files in the commit.

| Code                         | Copies                                                                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| pg-boss's `Db` over the port | `src/queue/pg-boss.turn-queue.ts` (`PgBossTurnQueue.bind`), `src/storage/postgres-agent-storage.ts` (`PostgresAgentStorage.admit`) |

## pg-boss's `Db` over the port

- Same: the `bossParameters` schema with its comment, and the adapter:

  ```ts
  const bossParameters = z.custom<PostgresParameter[]>();

  const db: Db = {
    executeSql: async (text, values = []) => ({
      rows: [...(await database.query(text, bossParameters.parse(values)))],
    }),
  };
  ```

  `database` is a `PostgresStoreDatabase` bound to the transaction, so a
  pg-boss statement is refused while an inner transaction of a bound store
  runs, and after the transaction has ended. pg-boss types the values of a
  statement as `unknown` and a result as mutable rows; the port takes typed
  parameters and gives readonly rows.

- Differs: how `database` is made. The queue has no schema of the stores, and
  its statements name pg-boss's own tables, so `bind` makes a
  `PostgresStoreDatabase` from the transaction alone. `admit` binds the one the
  storage holds.

- Differs: what runs on it. The queue sends turns and reads the activity of a
  conversation; `admit` sends the settle intents and gives the `Db` to
  `PgBossWakeScheduler.bind` for the sandbox idle wakes.
