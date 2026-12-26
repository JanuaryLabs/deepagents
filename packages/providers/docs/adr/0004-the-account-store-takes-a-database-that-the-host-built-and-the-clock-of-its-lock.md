# The account store takes a database that the host built, and the clock of its lock

Status: accepted. Ezz accepted the store shape on 2026-12-17 (zukhruf root ADR 0016), and on 2026-12-26 he ruled that the stores of this repo move to it now (#9065). This is the first of them.

## Context

`PostgresAccountStore` had three statics. A host called `install({ pool, schema })` and then `open({ pool, schema })`; a host that forgot `install` got a `SchemaDriftError` at `open`. `open` built the queryable and the database of the lock store by itself, and gave the lock store `globalThis` as its clock. Its statements ran on `PostgresStoreDatabase` of `@deepagents/context`, the only reason for this package to depend on context.

zukhruf root ADR 0016 rules one class for each concept, over a database of `@zukhruf/database` that the host builds once.

## Decision

- The class is `AccountStore`, and its constructor is its only way in: `new AccountStore(database, { clock })`. It runs no query. `declaration`, `install` and `open` are gone, with no alias.
- `database` is a `PostgresDatabase` over a data source, because the lock store reserves a connection for each key. The host chooses the driver, the schema and `migrate`. The store has one engine, so it has no driver class.
- The store provisions before its first statement, with `rows: 'keep'`. `provision()` is public for a deploy step, or for a host that wants a missing table to fail at its start.
- `clock` is a `Clock` of `@zukhruf/async`, required, and goes to the heartbeat of the lock. It is not the `WallClock` of the accounts (ADR 0002): the store reads no wall time.
- The DDL text and the name `@deepagents/agent/account-store` do not change. The name is the owner in the ledger of schema-drift, and a new one would make a live schema refuse. The key of the owner's lock stays, so a host of the version before and a host of this one exclude each other.
- A write whose count matters has `RETURNING`, because the port of `@zukhruf/sql` gives rows and no row count.

## Alternatives

- Keep `{ pool, schema }` and provision inside: the store would build a database of its own, so two stores of one host would not share their provisions, and the queryable would be built in library code.
- A default of `globalThis` for the clock: zukhruf root ADR 0004 keeps the global clock out of library code.

## Consequences

- A host writes `new PostgresDatabase(new NodePostgresQueryable(pool), { schema })` once, and depends on `@zukhruf/database` and `@zukhruf/sql`.
- A missing or stale table no longer fails at the start of the host, but at the first verb, unless the host calls `provision()`.
- `provision()` does not make the sequence of the lock store: `PostgresStore` of `@zukhruf/mutex` makes it at the first lock and has no public provision. Over `migrate: false`, a process that may migrate must have taken one lock.
- A live schema needs no migration from release 7.125.3 on (the first with fd29791f); the first statement moves an older one, which still has a `fence` column and which the old `open` refused, so the host stops the old instances first, as the [claude README](../../src/claude/README.md#application-owned-accounts) says.
- A statement that Postgres refuses rejects with `PostgresError` of `@zukhruf/sql`, no longer with pg's own `DatabaseError`: the SQLSTATE is in `error.sqlState`, and pg's error, with its `code` and `constraint`, is `error.cause`, so a host that matched `instanceof pg.DatabaseError` or read `error.code` or `error.constraint` no longer matches.
- This package no longer depends on `@deepagents/context` or on a peer `pg`.
