# Copied: the pg-boss `Db` over a transaction of the stores

pg-boss runs the statements of one call on the `Db` that the caller passes. The
storage passes one over a `PostgresDatabaseTransaction` of @zukhruf/database, so
that a job commits with the rows of the stores, and gives it to
`PgBossTurnQueue.bind` and `PgBossWakeScheduler.bind`. A test of the turn queue
makes the same one. Under the Rule of Three the two copies stay until a third
place needs the code (backlog item #11489). Until then, mirror every fix in both
copies and name both files in the commit.

| Code                         | Copies                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| pg-boss's `Db` over the port | `src/storage/postgres-agent-storage.ts` (`PostgresAgentStorage.admit`), `src/queue/pg-boss.turn-queue.bind.integration.test.ts` (`bossDatabase`) |

## pg-boss's `Db` over the port

- Same: the `bossParameters` schema, and the adapter:

  ```ts
  const bossParameters = z.custom<PostgresParameter[]>();

  const db: Db = {
    executeSql: async (text, values = []) => ({
      rows: [...(await tx.queryable.query(text, bossParameters.parse(values)))],
    }),
  };
  ```

  @zukhruf/sql refuses a pg-boss statement while an inner transaction of a
  bound store runs, and after the transaction has ended. pg-boss types the
  values of a statement as `unknown` and a result as mutable rows; the port
  takes typed parameters and gives readonly rows.

- Differs: what runs on it. `admit` sends the settle intents and gives the `Db`
  to the turn queue and to the sandbox idle wakes; the test gives it to the turn
  queue alone. The copy that `PgBossTurnQueue.bind` had went when `bind` took
  the `Db` of its caller (#9065).
