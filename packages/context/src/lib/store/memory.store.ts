import { open } from '@zukhruf/sqlite-open';
import type { DatabaseSync } from 'node:sqlite';

import { SqliteContextStore } from './sqlite.store.ts';

/**
 * An empty `:memory:` database that holds the store's objects. No other
 * connection reaches a memory database, so the store is its only host and
 * applies the declarations itself.
 */
function memoryDatabase(): DatabaseSync {
  const db = open(':memory:');
  SqliteContextStore.declaration.apply(db, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(db, { rows: 'replace' });
  return db;
}

/**
 * In-memory context store.
 *
 * Uses SQLite's :memory: database for non-persistent storage.
 * Useful for testing and short-lived sessions.
 */
export class InMemoryContextStore extends SqliteContextStore {
  constructor() {
    super(memoryDatabase());
  }
}
