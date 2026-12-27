import { SqliteDatabase } from '@zukhruf/database/sqlite';
import { open } from '@zukhruf/sqlite-open';

import { ContextStore } from './context-store.ts';

/**
 * A context store in an in-memory SQLite database of its own, for tests and
 * short-lived sessions.
 */
export class InMemoryContextStore extends ContextStore<'sqlite'> {
  constructor() {
    super(new SqliteDatabase(open(':memory:')));
  }
}
