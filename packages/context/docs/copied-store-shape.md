# Copied: the shape of a store over a host-built database

A store of this repo is one class over a database of @zukhruf/database that the
host built (#9065). Four stores in three packages have the same frame around
their own verbs and SQL, and no code is shared.

The copies are a decision of the design of #9065: "Every store copies its four
parts": the class, `readonly engine: E`, a driver for each engine that
`database.engine` picks, and `#run`. By the Rule of Three the third copy
extracts instead. The backlog item #11590 holds the count and that open
decision: move the frame into @zukhruf/database, or keep the copies. Until it is
decided, mirror a fix in one of the copied parts in every copy, and name all the
files in the commit.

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

## The copied parts

The lines are of 2026-12-27; the name finds the part when they have moved.

**The engines: 3 copies.** `interface Engines` and `type Engine`.

- `packages/context/src/lib/store/engines.ts:6`: `sqlite`, `postgres` and `sqlserver`.
- `packages/team/src/mailbox/engines.ts:5`: `sqlite` and `postgres`.
- `packages/sessions/src/deleted-conversations/engines.ts:5`: the same as team's but for the comment.

`StreamStore` imports context's and leaves out `sqlserver` (`type StreamEngine`, `stream-store.ts:24`): only the chats run on SQL Server.

**The signal of a driver's verb: 4 copies.** `type Signal`, byte-identical.

- `packages/context/src/lib/store/drivers/context-driver.ts:23`
- `packages/context/src/lib/stream/drivers/stream-driver.ts:11`
- `packages/team/src/mailbox/drivers/mailbox-driver.ts:10`
- `packages/sessions/src/deleted-conversations/drivers/deleted-conversation-driver.ts:1`

**The frame of the class: 4 copies.** The `drivers` lookup, `engine`, the constructor that runs no query, `provision`, `bind` and `#run`.

| Class                      | `drivers` | `engine` | constructor | `provision` | `bind` | `#run` |
| -------------------------- | --------- | -------- | ----------- | ----------- | ------ | ------ |
| `ContextStore`             | :32       | :79      | :84         | :94         | :103   | :116   |
| `StreamStore`              | :26       | :90      | :95         | :105        | :114   | :127   |
| `MailboxStore`             | :16       | :41      | :46         | :56         | :66    | :79    |
| `DeletedConversationStore` | :13       | :41      | :46         | :56         | :65    | :78    |

- Same: a bound store names its tables in its own schema and runs in the transaction, so `bind` gives the Postgres driver the transaction and the schema of the store's database.
- Differs: the engines in `drivers`, the names of the class and its drivers, and the verbs, which each concept has for itself. The comment of `MailboxStore.bind` adds that a write holds the recipient's lock until the transaction ends. The comment of each class names the verbs that read before they write.

**The bound guard of a Postgres driver: 4 copies.** `if (!('provision' in this.#at)) return undefined;` with its comment, in `provision`; the constructor takes `at` and `schema`.

- `packages/context/src/lib/store/drivers/postgres-context-driver.ts:264`
- `packages/context/src/lib/stream/drivers/postgres-stream-driver.ts:122`
- `packages/team/src/mailbox/drivers/postgres-mailbox-driver.ts:69`
- `packages/sessions/src/deleted-conversations/drivers/postgres-deleted-conversation-driver.ts:34`

Differs: the two of context name the type of `at` `PostgresPlace` (`packages/context/src/lib/store/postgres-place.ts:7`); team and sessions write the same union out.

**The row of a `SELECT EXISTS`: 2 copies.** `existsRows`, byte-identical.

- `packages/team/src/mailbox/drivers/postgres-mailbox-driver.ts:34`
- `packages/sessions/src/deleted-conversations/drivers/postgres-deleted-conversation-driver.ts:14`

## The copied tests

**The engines table of a contract test: 3 copies.** `interface OpenDatabase` and `engines`.

- `packages/context/test/store-contract/one-stream-store.test.ts:15`
- `packages/team/test/one-mailbox-store.integration.test.ts:33`
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:18`: adds `makeStale`, which makes the next provision rebuild the table.

**The first write in a deferred `BEGIN` waits for the write lock: 4 copies.** Each has the first write of its own store.

- `packages/context/test/sqlite/host-transaction.integration.test.ts:75`
- `packages/context/test/sqlite/stream-host-transaction.integration.test.ts:44`
- `packages/team/test/mailbox.host-transaction.integration.test.ts:50`
- `packages/sessions/test/deleted-conversations.host-transaction.integration.test.ts:30`

**A store bound to a transaction of another schema writes in its own: 3 copies.**

- `packages/context/test/postgres/postgres-transaction-bind.integration.test.ts:129`: `ContextStore` and `StreamStore` in one transaction.
- `packages/team/test/mailbox.postgres-transaction.integration.test.ts:87`
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:130`

**A verb that waits for a lock ends with its signal: 4 copies.** The two of context test `updateChat` alone; team and sessions have one test for each verb that waits for that lock. `StreamStore` has no such test.

- `packages/context/test/postgres/postgres-context-store.integration.test.ts:238`: behind a lock of the chat's row.
- `packages/context/test/sqlserver/sqlserver-context-store.integration.test.ts:53`: the same on SQL Server.
- `packages/team/test/one-mailbox-store.integration.test.ts:193`: behind the recipient's lock.
- `packages/sessions/test/one-deleted-conversation-store.integration.test.ts:171`: behind a lock of the table.
