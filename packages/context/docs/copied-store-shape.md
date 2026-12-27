# Copied: the shape of a store over a host-built database

A store of this repo is one class over a database of @zukhruf/database that the
host built (#9065). Six stores in four packages have the same frame around
their own verbs and SQL, and no code is shared.

The copies are a decision of the design of #9065: "Every store copies its four
parts": the class, `readonly engine: E`, a driver for each engine that
`database.engine` picks, and `#run`. By the Rule of Three the third copy
extracts instead. The backlog item #11590 held the count and that decision: move
the frame into @zukhruf/database, or keep the copies. It was decided on
2026-12-27, with the count at six stores: the copies stay, and no frame moves
into @zukhruf/database. So mirror a fix in one of the copied parts in every
copy, and name all the files in the commit.

## The source and the copies

The source is `ContextStore` with its drivers and `engines.ts` (step 4 of
#9065). Its lookup `drivers[database.engine](database)` follows
@zukhruf/checkpoint (`packages/checkpoint/src/checkpoints.ts` in the zukhruf
repo).

| Store                               | Class                                                                          | Drivers                                                |
| ----------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------ |
| `ContextStore` (the source)         | `packages/context/src/lib/store/context-store.ts:77`                           | `packages/context/src/lib/store/drivers/`              |
| `StreamStore` (step 5)              | `packages/context/src/lib/stream/stream-store.ts:88`                           | `packages/context/src/lib/stream/drivers/`             |
| `MailboxStore` (step 6)             | `packages/team/src/mailbox/mailbox-store.ts:39`                                | `packages/team/src/mailbox/drivers/`                   |
| `DeletedConversationStore` (step 6) | `packages/sessions/src/deleted-conversations/deleted-conversation-store.ts:39` | `packages/sessions/src/deleted-conversations/drivers/` |
| `AdmittedMessageStore` (step 7)     | `packages/agent/src/admitted-messages/store.ts:43`                             | `packages/agent/src/admitted-messages/drivers/`        |
| `SandboxUseStore` (step 7)          | `packages/agent/src/sandbox-uses/store.ts:38`                                  | `packages/agent/src/sandbox-uses/drivers/`             |

## The copied parts

The lines are of 2026-12-27; the name finds the part when they have moved.

**The engines: 4 copies.** `interface Engines` and `type Engine`.

- `packages/context/src/lib/store/engines.ts:6`: `sqlite`, `postgres` and `sqlserver`.
- `packages/team/src/mailbox/engines.ts:5`: `sqlite` and `postgres`.
- `packages/sessions/src/deleted-conversations/engines.ts:5`: the same as team's but for the comment.
- `packages/agent/src/storage/engines.ts:5`: the same too; both stores of the package import it.

`StreamStore` imports context's and leaves out `sqlserver` (`type StreamEngine`, `stream-store.ts:24`): only the chats run on SQL Server.

**The signal of a driver's verb: 6 copies.** `type Signal`, byte-identical.

- `packages/context/src/lib/store/drivers/context-driver.ts:23`
- `packages/context/src/lib/stream/drivers/stream-driver.ts:11`
- `packages/team/src/mailbox/drivers/mailbox-driver.ts:10`
- `packages/sessions/src/deleted-conversations/drivers/deleted-conversation-driver.ts:1`
- `packages/agent/src/admitted-messages/drivers/admitted-message-driver.ts:1`
- `packages/agent/src/sandbox-uses/drivers/sandbox-use-driver.ts:3`

**The frame of the class: 6 copies.** The `drivers` lookup, `engine`, the constructor that runs no query, `provision`, `bind` and `#run`.

| Class                      | `drivers` | `engine` | constructor | `provision` | `bind` | `#run` |
| -------------------------- | --------- | -------- | ----------- | ----------- | ------ | ------ |
| `ContextStore`             | :32       | :79      | :84         | :94         | :103   | :116   |
| `StreamStore`              | :26       | :90      | :95         | :105        | :114   | :127   |
| `MailboxStore`             | :16       | :41      | :46         | :56         | :66    | :79    |
| `DeletedConversationStore` | :13       | :41      | :46         | :56         | :65    | :78    |
| `AdmittedMessageStore`     | :17       | :45      | :50         | :60         | :69    | :82    |
| `SandboxUseStore`          | :11       | :40      | :45         | :55         | :64    | :77    |

- Same: a bound store names its tables in its own schema and runs in the transaction, so `bind` gives the Postgres driver the transaction and the schema of the store's database.
- Differs: the engines in `drivers`, the names of the class and its drivers, and the verbs, which each concept has for itself. The comment of `MailboxStore.bind` adds that a write holds the recipient's lock until the transaction ends. The comment of each class names the verbs that read before they write.

**The bound guard of a Postgres driver: 6 copies.** `if (!('provision' in this.#at)) return undefined;` with its comment, in `provision`; the constructor takes `at` and `schema`.

- `packages/context/src/lib/store/drivers/postgres-context-driver.ts:264`
- `packages/context/src/lib/stream/drivers/postgres-stream-driver.ts:122`
- `packages/team/src/mailbox/drivers/postgres-mailbox-driver.ts:69`
- `packages/sessions/src/deleted-conversations/drivers/postgres-deleted-conversation-driver.ts:34`
- `packages/agent/src/admitted-messages/drivers/postgres-admitted-message-driver.ts:31`
- `packages/agent/src/sandbox-uses/drivers/postgres-sandbox-use-driver.ts:42`

Differs: the two of context name the type of `at` `PostgresPlace` (`packages/context/src/lib/store/postgres-place.ts:7`); team, sessions and agent write the same union out.

**The row of a `SELECT EXISTS`: 2 copies.** `existsRows`, byte-identical.

- `packages/team/src/mailbox/drivers/postgres-mailbox-driver.ts:34`
- `packages/sessions/src/deleted-conversations/drivers/postgres-deleted-conversation-driver.ts:14`

## The copied tests

**The engines table of a contract test: 5 copies.** `interface OpenDatabase` and `engines`.

- `packages/context/test/store-contract/one-stream-store.test.ts:21`
- `packages/team/test/one-mailbox-store.integration.test.ts:33`
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:18`: adds `makeStale`, which makes the next provision rebuild the table.
- `packages/agent/src/admitted-messages/one-admitted-message-store.integration.test.ts:18`: with `makeStale`.
- `packages/agent/src/sandbox-uses/one-sandbox-use-store.integration.test.ts:18`: with `makeStale`.

**The first write in a deferred `BEGIN` waits for the write lock: 6 copies.** Each has the first write of its own store.

- `packages/context/test/sqlite/host-transaction.integration.test.ts:75`
- `packages/context/test/sqlite/stream-host-transaction.integration.test.ts:44`
- `packages/team/test/mailbox.host-transaction.integration.test.ts:50`
- `packages/sessions/test/deleted-conversations.host-transaction.integration.test.ts:30`
- `packages/agent/src/admitted-messages/admitted-messages.host-transaction.integration.test.ts:30`
- `packages/agent/src/sandbox-uses/sandbox-uses.host-transaction.integration.test.ts:30`

**A store bound to a transaction of another schema writes in its own: 5 copies.**

- `packages/context/test/postgres/postgres-transaction-bind.integration.test.ts:129`: `ContextStore` and `StreamStore` in one transaction.
- `packages/team/test/mailbox.postgres-transaction.integration.test.ts:88`; the test at :121 holds the schema in the recipient's lock too.
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:130`
- `packages/agent/src/admitted-messages/one-admitted-message-store.integration.test.ts:165`
- `packages/agent/src/sandbox-uses/one-sandbox-use-store.integration.test.ts:150`

**A verb that waits for a lock ends with its signal: 7 copies.** The two of `ContextStore` test `updateChat` alone; the others have one test for each verb that waits for that lock.

- `packages/context/test/postgres/postgres-context-store.integration.test.ts:238`: behind a lock of the chat's row.
- `packages/context/test/sqlserver/sqlserver-context-store.integration.test.ts:53`: the same on SQL Server.
- `packages/team/test/one-mailbox-store.integration.test.ts:193`: behind the recipient's lock.
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:171`: behind a lock of the table.
- `packages/context/test/store-contract/one-stream-store.test.ts:296`: behind a lock of both tables.
- `packages/agent/src/admitted-messages/one-admitted-message-store.integration.test.ts:223`: behind a lock of the table.
- `packages/agent/src/sandbox-uses/one-sandbox-use-store.integration.test.ts:207`: the same.

**A stale table is rebuilt and keeps its rows: 8 copies.** The two of agent have the form of the one of sessions; each of the others makes its own tables stale.

- `packages/context/test/sqlite/existing-file.integration.test.ts:233`: `ContextStore`, 'adds a column a table lacks and keeps its rows'.
- `packages/context/test/sqlite/existing-file.integration.test.ts:280`: `StreamStore`, the same name.
- `packages/context/test/postgres/postgres-context-store.integration.test.ts:111`: 'keeps the rows of a schema that keeps message data as jsonb, and the foreign keys to its messages, when the store provisions'.
- `packages/team/test/mailbox.existing-file.integration.test.ts:19`: 'rebuilds tables that differ from the declaration and keeps their rows', on SQLite.
- `packages/team/test/one-mailbox-store.integration.test.ts:113`: 'rebuilds the tables of a schema with no ledger at the first verb of a new host and keeps their rows', on Postgres.
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:109`: 'rebuilds a stale table at the first verb of a new host and keeps its tombstones', on both engines.
- `packages/agent/src/admitted-messages/one-admitted-message-store.integration.test.ts:140`: 'rebuilds a stale table at the first verb of a new host and keeps its rows', on both engines.
- `packages/agent/src/sandbox-uses/one-sandbox-use-store.integration.test.ts:125`: the same name, on both engines.

**A store with `migrate: false` refuses an empty database: 6 copies.** All but the first are 'refuses an empty database that it may not migrate at each verb, and fits it once another store has made the table' ('the tables' in context and team), on both engines.

- `packages/context/test/postgres/live-schema.integration.test.ts:103`: `ContextStore`, 'a store over a database that may not migrate rejects on an empty database and makes nothing', on Postgres alone.
- `packages/context/test/store-contract/one-stream-store.test.ts:198`
- `packages/team/test/one-mailbox-store.integration.test.ts:97`
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:97`
- `packages/agent/src/admitted-messages/one-admitted-message-store.integration.test.ts:124`
- `packages/agent/src/sandbox-uses/one-sandbox-use-store.integration.test.ts:112`

**A write inside a SQLite transaction that throws is gone: 6 copies.** All but the first also show that the tables are made again.

- `packages/context/test/sqlite/host-transaction.integration.test.ts:20`: 'the writes of a store inside a transaction of its database are gone when the transaction throws'; the test at :49 shows that the tables are made again.
- `packages/context/test/sqlite/stream-host-transaction.integration.test.ts:14`: 'the writes of a stream store inside a transaction of its database are gone when the transaction throws, and its tables are made again'.
- `packages/team/test/mailbox.host-transaction.integration.test.ts:22`: 'the writes of a mailbox inside a transaction of its database are gone when the transaction throws, and its tables are made again'.
- `packages/sessions/test/deleted-conversations.host-transaction.integration.test.ts:11`: 'a tombstone that is added inside a transaction of its database is gone when the transaction throws, and the table is made again'.
- `packages/agent/src/admitted-messages/admitted-messages.host-transaction.integration.test.ts:11`: 'a digest that is recorded inside a transaction of its database is gone when the transaction throws, and the table is made again'.
- `packages/agent/src/sandbox-uses/sandbox-uses.host-transaction.integration.test.ts:11`: 'a use that is recorded inside a transaction of its database is gone when the transaction throws, and the table is made again'.
