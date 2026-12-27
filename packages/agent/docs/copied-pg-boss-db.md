# Copied: the pg-boss `Db` over a transaction of the stores

pg-boss runs the statements of one call on the `Db` that the caller passes. The
package makes one over the Postgres port of @zukhruf/sql, so that a job commits
with the rows of the stores: `PostgresAgentStorage.admit` gives it to
`PgBossTurnQueue.bind` and `PgBossWakeScheduler.bind`, and `ScheduledTasks` runs
its statements and its jobs on it. The class is internal, so the one test file
that binds a queue to a transaction itself has a copy of it in a fixture
(`src/queue/pg-boss.turn-queue.bind.integration.test.ts`). Under the Rule of
Three the two copies stay until a third place needs the code (backlog item
#11489). Until then, mirror every fix in both copies and name both files in the
commit.

| Code                         | Copies                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------- |
| pg-boss's `Db` over the port | `src/queue/queryable-db.ts` (`QueryableDb`), `src/testing/boss-database.fixture.ts` (`bossDatabase`) |

## pg-boss's `Db` over the port

- Same: the schema that names pg-boss's values as the port's parameters, and the
  adapter:

  ```ts
  executeSql: async (text, values = []) => ({
    rows: [...(await queryable.query(text, parameters.parse(values)))],
  }),
  ```

  @zukhruf/sql refuses a pg-boss statement while an inner transaction of a
  bound store runs, and after the transaction has ended. pg-boss types the
  values of a statement as `unknown` and a result as mutable rows; the port
  takes typed parameters and gives readonly rows.

- Differs: `QueryableDb` takes a queryable and `bossDatabase` the transaction of
  a `PostgresDatabase`. Until #9065 step 10 the product's copy stood in
  `PostgresAgentStorage.admit`; the copy that `PgBossTurnQueue.bind` had went
  when `bind` took the `Db` of its caller.
