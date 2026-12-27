import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import {
  SQLITE_CONSTRAINT_FOREIGNKEY,
  SQLITE_ERROR,
  sqliteResultCode,
} from '@zukhruf/sqlite-open';
import { transaction } from '@zukhruf/sqlite-transaction';
import type { DatabaseSync, SQLInputValue, SQLTagStore } from 'node:sqlite';
import { z } from 'zod';

import { parseJson, parseJsonObject } from '../columns.ts';
import {
  SEARCH_BACKFILL,
  declaration,
  searchDeclaration,
} from '../ddl.sqlite.ts';
import { SearchQuerySyntaxError } from '../search-query-syntax-error.ts';
import type {
  BranchData,
  BranchInfo,
  ChatData,
  ChatInfo,
  ChatUpdater,
  CheckpointData,
  CheckpointInfo,
  GraphBranch,
  GraphCheckpoint,
  ListChatsOptions,
  MessageData,
  SearchResult,
  StoredChatData,
} from '../store.ts';
import { ChatNotFoundError } from '../store.ts';
import {
  type ContextDriver,
  MAX_CHAIN,
  type Search,
  type Signal,
  type StoredGraph,
  indexedText,
} from './context-driver.ts';

// Row shapes as node:sqlite returns them for ddl.sqlite.ts: INTEGER columns
// are numbers, TEXT columns strings, and JSON is stored as TEXT.

const chatColumns = z.object({
  id: z.string(),
  userId: z.string(),
  title: z.string().nullable(),
  metadata: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const storedChat = chatColumns.transform(toStoredChat);

const chatInfo = chatColumns
  .extend({ messageCount: z.number(), branchCount: z.number() })
  .transform((row): ChatInfo => ({
    ...toStoredChat(row),
    messageCount: row.messageCount,
    branchCount: row.branchCount,
  }));

const messageColumns = z.object({
  id: z.string(),
  chatId: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  type: z.string().nullable(),
  data: z.string(),
  createdAt: z.number(),
});

const storedMessage = messageColumns.transform(toMessage);

const searchResult = messageColumns
  .extend({ rank: z.number(), snippet: z.string() })
  .transform((row): SearchResult => ({
    message: toMessage(row),
    rank: row.rank,
    snippet: row.snippet,
  }));

const storedBranch = z
  .object({
    id: z.string(),
    chatId: z.string(),
    name: z.string(),
    headMessageId: z.string().nullable(),
    isActive: z.number(),
    createdAt: z.number(),
  })
  .transform((row): BranchData => ({
    id: row.id,
    chatId: row.chatId,
    name: row.name,
    headMessageId: row.headMessageId,
    isActive: row.isActive === 1,
    createdAt: row.createdAt,
  }));

const branchInfo = z
  .object({
    id: z.string(),
    name: z.string(),
    headMessageId: z.string().nullable(),
    isActive: z.number(),
    createdAt: z.number(),
    messageCount: z.number(),
  })
  .transform((row): BranchInfo => ({
    id: row.id,
    name: row.name,
    headMessageId: row.headMessageId,
    isActive: row.isActive === 1,
    messageCount: row.messageCount,
    createdAt: row.createdAt,
  }));

const storedCheckpoint = z.object({
  id: z.string(),
  chatId: z.string(),
  name: z.string(),
  messageId: z.string(),
  createdAt: z.number(),
}) satisfies z.ZodType<CheckpointData>;

const checkpointInfo = z.object({
  id: z.string(),
  name: z.string(),
  messageId: z.string(),
  createdAt: z.number(),
}) satisfies z.ZodType<CheckpointInfo>;

const idRow = z.object({ id: z.string() });
const ftsRowidRow = z.object({ ftsRowid: z.number() });

const hasChildrenRow = z.object({ hasChildren: z.number() });

const graphMessage = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  data: z.string().transform(parseJson),
  createdAt: z.number(),
});

const graphBranch = z
  .object({
    name: z.string(),
    headMessageId: z.string().nullable(),
    isActive: z.number(),
  })
  .transform((row): GraphBranch => ({
    name: row.name,
    headMessageId: row.headMessageId,
    isActive: row.isActive === 1,
  }));

const graphCheckpoint = z.object({
  name: z.string(),
  messageId: z.string(),
}) satisfies z.ZodType<GraphCheckpoint>;

function toStoredChat(row: z.output<typeof chatColumns>): StoredChatData {
  return {
    id: row.id,
    userId: row.userId,
    title: row.title ?? undefined,
    metadata:
      row.metadata !== null && row.metadata !== ''
        ? parseJsonObject(row.metadata)
        : undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toMessage(row: z.output<typeof messageColumns>): MessageData {
  return {
    id: row.id,
    chatId: row.chatId,
    parentId: row.parentId,
    name: row.name,
    type: row.type ?? undefined,
    data: parseJson(row.data),
    createdAt: row.createdAt,
  };
}

// FTS5 reads the MATCH text when the statement runs, and rejects a query it
// cannot parse with SQLITE_ERROR and one of these messages.
function isFts5QueryError(error: unknown): boolean {
  return (
    Error.isError(error) &&
    sqliteResultCode(error)?.extendedCode === SQLITE_ERROR &&
    /^(?:fts5: syntax error near |no such column: |unterminated string$|unknown special query: |expected integer, got )/.test(
      error.message,
    )
  );
}

/**
 * The arguments of one tag-store call, for a write whose result nobody reads.
 * The tag store caches the statement and prepares it again when the host
 * reopens the database, which a StatementSync kept here would not survive.
 * The same function is in ../../stream/drivers/sqlite-stream-driver.ts.
 */
function statement(
  strings: TemplateStringsArray,
  ...values: SQLInputValue[]
): [TemplateStringsArray, ...SQLInputValue[]] {
  return [strings, ...values];
}

/**
 * The search tables in one phase of their provision. The database keeps which
 * declarations fit, but not whether the search rows have their rowids.
 */
interface SearchTables {
  /** Makes the tables fit, and gives the phase that they are in after it. */
  provision(signal: Signal): SearchTables;
}

/**
 * A provision that no rollback can undo has ended, so nothing is left to read.
 * A read before each verb would open the snapshot of a deferred transaction of
 * the host, whose first write then fails at once instead of waiting for the
 * lock.
 */
const committedSearchTables: SearchTables = {
  provision: () => committedSearchTables,
};

/** No provision has ended outside a transaction of the host yet. */
class UncommittedSearchTables implements SearchTables {
  readonly #database: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.#database = database;
  }

  provision(signal: Signal): SearchTables {
    const { connection } = this.#database;
    const provisionTables = () => {
      this.#database.provision(searchDeclaration, { rows: 'replace', signal });
    };
    // A file from before messages_fts_rowids can hold search rows without one.
    const filled = connection
      .prepare(`SELECT 1 FROM sqlite_schema WHERE name = 'messages_fts_rowids'`)
      .get();
    if (filled === undefined) {
      const fill = () => {
        provisionTables();
        connection.exec(SEARCH_BACKFILL);
      };
      if (connection.isTransaction) fill();
      else this.#database.transaction(fill);
    } else {
      provisionTables();
    }
    // A rollback of the host's transaction can undo what ran inside it.
    return connection.isTransaction ? this : committedSearchTables;
  }
}

/**
 * The SQL of the context store on SQLite. No method awaits, so its SQL has run
 * when its call returns. A write of several statements is an immediate
 * transaction, or a savepoint inside the one that the host has open.
 */
export class SqliteContextDriver implements ContextDriver {
  readonly #database: SqliteDatabase;
  readonly #db: DatabaseSync;
  readonly #sql: SQLTagStore;
  #searchTables: SearchTables;

  constructor(database: SqliteDatabase) {
    this.#database = database;
    this.#db = database.connection;
    this.#sql = this.#db.createTagStore();
    this.#searchTables = new UncommittedSearchTables(database);
  }

  provision(signal: Signal): undefined {
    this.#database.provision(declaration, { rows: 'keep', signal });
    this.#searchTables = this.#searchTables.provision(signal);
  }

  async createChat(chat: ChatData): Promise<StoredChatData> {
    return this.#write(() => {
      // createdAt and updatedAt are set by the DEFAULT of the columns
      const created = storedChat.parse(
        this.#db
          .prepare(
            `INSERT INTO chats (id, userId, title, metadata)
             VALUES (?, ?, ?, ?)
             RETURNING *`,
          )
          .get(
            chat.id,
            chat.userId,
            chat.title ?? null,
            chat.metadata ? JSON.stringify(chat.metadata) : null,
          ),
      );
      this.#db
        .prepare(
          `INSERT INTO branches (id, chatId, name, headMessageId, isActive, createdAt)
           VALUES (?, ?, 'main', NULL, 1, ?)`,
        )
        .run(crypto.randomUUID(), chat.id, Date.now());
      return created;
    });
  }

  async upsertChat(chat: ChatData): Promise<StoredChatData> {
    return this.#write(() => {
      // Insert if not exists, no-op update if exists (to trigger RETURNING)
      const upserted = storedChat.parse(
        this.#db
          .prepare(
            `INSERT INTO chats (id, userId, title, metadata)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET id = excluded.id
             RETURNING *`,
          )
          .get(
            chat.id,
            chat.userId,
            chat.title ?? null,
            chat.metadata ? JSON.stringify(chat.metadata) : null,
          ),
      );
      // INSERT OR IGNORE uses the UNIQUE(chatId, name) constraint
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO branches (id, chatId, name, headMessageId, isActive, createdAt)
           VALUES (?, ?, 'main', NULL, 1, ?)`,
        )
        .run(crypto.randomUUID(), chat.id, Date.now());
      return upserted;
    });
  }

  async getChat(chatId: string): Promise<StoredChatData | undefined> {
    return this.#chat(chatId);
  }

  async updateChat(
    chatId: string,
    update: ChatUpdater,
  ): Promise<StoredChatData> {
    return this.#write(() => {
      const current = this.#chat(chatId);
      if (!current) throw new ChatNotFoundError(chatId);

      const updates = update(current);
      if (updates === undefined) return current;

      const setClauses: string[] = ["updatedAt = strftime('%s', 'now') * 1000"];
      const params: SQLInputValue[] = [];
      if (updates.title !== undefined) {
        setClauses.push('title = ?');
        params.push(updates.title);
      }
      if (updates.metadata !== undefined) {
        setClauses.push('metadata = ?');
        params.push(JSON.stringify(updates.metadata));
      }
      params.push(chatId);
      return storedChat.parse(
        this.#db
          .prepare(
            `UPDATE chats SET ${setClauses.join(', ')} WHERE id = ? RETURNING *`,
          )
          .get(...params),
      );
    });
  }

  async listChats(options: ListChatsOptions): Promise<ChatInfo[]> {
    const params: SQLInputValue[] = [];
    const whereClauses: string[] = [];
    let limitClause = '';

    if (options.userId !== undefined && options.userId !== '') {
      whereClauses.push('c.userId = ?');
      params.push(options.userId);
    }

    if (options.metadata) {
      const { key, value } = options.metadata;
      // json_each gives each number its own type, so 1 and 1.0 are made one.
      whereClauses.push(`EXISTS (
            SELECT 1 FROM json_each(c.metadata) AS field
            JOIN json_each(?) AS wanted
              ON field.key = wanted.key
              AND field.atom IS wanted.atom
              AND replace(field.type, 'real', 'integer') = replace(wanted.type, 'real', 'integer')
          )`);
      params.push(JSON.stringify({ [key]: value }));
    }

    const whereClause =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    if (options.limit !== undefined) {
      limitClause = ' LIMIT ?';
      params.push(options.limit);
      if (options.offset !== undefined) {
        limitClause += ' OFFSET ?';
        params.push(options.offset);
      }
    }

    return z.array(chatInfo).parse(
      this.#db
        .prepare(
          `SELECT
          c.id,
          c.userId,
          c.title,
          c.metadata,
          c.createdAt,
          c.updatedAt,
          COUNT(DISTINCT m.id) as messageCount,
          COUNT(DISTINCT b.id) as branchCount
        FROM chats c
        LEFT JOIN messages m ON m.chatId = c.id
        LEFT JOIN branches b ON b.chatId = c.id
        ${whereClause}
        GROUP BY c.id
        ORDER BY c.updatedAt DESC${limitClause}`,
        )
        .all(...params),
    );
  }

  async deleteChat(
    chatId: string,
    userId: string | undefined,
  ): Promise<boolean> {
    return this.#write(() => {
      const messageIds = z
        .array(idRow)
        .parse(
          this.#db
            .prepare('SELECT id FROM messages WHERE chatId = ?')
            .all(chatId),
        );

      const { changes } =
        userId === undefined
          ? this.#db.prepare('DELETE FROM chats WHERE id = ?').run(chatId)
          : this.#db
              .prepare('DELETE FROM chats WHERE id = ? AND userId = ?')
              .run(chatId, userId);
      if (changes === 0) return false;

      // CASCADE handles messages, branches and checkpoints, not a virtual table
      for (const { id } of messageIds) {
        // A message has no search row after a replace of the search tables.
        const indexed = ftsRowidRow
          .optional()
          .parse(
            this.#sql
              .get`DELETE FROM messages_fts_rowids WHERE messageId = ${id} RETURNING ftsRowid`,
          );
        if (indexed) {
          this.#sql.run(
            ...statement`DELETE FROM messages_fts WHERE rowid = ${indexed.ftsRowid}`,
          );
        }
      }
      return true;
    });
  }

  async addMessages(messages: readonly MessageData[]): Promise<void> {
    try {
      this.#write(() => {
        for (const message of messages) {
          this.#sql.run(
            ...statement`INSERT INTO messages (id, chatId, parentId, name, type, data, createdAt)
       VALUES (${message.id}, ${message.chatId}, ${message.parentId}, ${message.name}, ${message.type ?? null}, ${JSON.stringify(message.data)}, ${message.createdAt})
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         type = excluded.type,
         data = excluded.data`,
          );
          this.#index(message);
        }
      });
    } catch (error) {
      this.#rethrowMissingChat(
        error,
        messages.map((message) => message.chatId),
      );
    }
  }

  async setMessageParent(
    messageId: string,
    parentId: string | null,
  ): Promise<boolean> {
    const { changes } = this.#sql
      .run`UPDATE messages SET parentId = ${parentId} WHERE id = ${messageId}`;
    return changes > 0;
  }

  async getMessage(messageId: string): Promise<MessageData | undefined> {
    return storedMessage
      .optional()
      .parse(this.#sql.get`SELECT * FROM messages WHERE id = ${messageId}`);
  }

  async getMessageChain(headId: string): Promise<MessageData[]> {
    // The walk goes from the head (newest) to the root (oldest), so the
    // deepest row comes first in chronological order.
    return z.array(storedMessage).parse(
      this.#sql.all`WITH RECURSIVE chain AS (
        SELECT *, 0 as depth FROM messages WHERE id = ${headId}
        UNION ALL
        SELECT m.*, c.depth + 1 FROM messages m
        INNER JOIN chain c ON m.id = c.parentId
        WHERE c.depth < ${MAX_CHAIN}
      )
      SELECT * FROM chain
      ORDER BY depth DESC`,
    );
  }

  async hasChildren(messageId: string): Promise<boolean> {
    const row = hasChildrenRow.parse(
      this.#sql
        .get`SELECT EXISTS(SELECT 1 FROM messages WHERE parentId = ${messageId}) as hasChildren`,
    );
    return row.hasChildren === 1;
  }

  async createBranch(branch: BranchData): Promise<void> {
    try {
      this.#db
        .prepare(
          `INSERT INTO branches (id, chatId, name, headMessageId, isActive, createdAt)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          branch.id,
          branch.chatId,
          branch.name,
          branch.headMessageId,
          branch.isActive ? 1 : 0,
          branch.createdAt,
        );
    } catch (error) {
      this.#rethrowMissingChat(error, [branch.chatId]);
    }
  }

  async getBranch(
    chatId: string,
    name: string,
  ): Promise<BranchData | undefined> {
    return storedBranch
      .optional()
      .parse(
        this.#db
          .prepare('SELECT * FROM branches WHERE chatId = ? AND name = ?')
          .get(chatId, name),
      );
  }

  async getActiveBranch(chatId: string): Promise<BranchData | undefined> {
    return storedBranch
      .optional()
      .parse(
        this.#sql
          .get`SELECT * FROM branches WHERE chatId = ${chatId} AND isActive = 1`,
      );
  }

  async setActiveBranch(chatId: string, branchId: string): Promise<void> {
    this.#write(() => {
      this.#db
        .prepare('UPDATE branches SET isActive = 0 WHERE chatId = ?')
        .run(chatId);
      this.#db
        .prepare('UPDATE branches SET isActive = 1 WHERE id = ?')
        .run(branchId);
    });
  }

  async updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
  ): Promise<boolean> {
    const result = this.#sql
      .run`UPDATE branches SET headMessageId = ${messageId} WHERE id = ${branchId} AND headMessageId IS ${expectedHeadMessageId}`;
    return result.changes > 0;
  }

  async listBranches(chatId: string): Promise<BranchInfo[]> {
    return z.array(branchInfo).parse(
      this.#db
        .prepare(
          `WITH RECURSIVE chain AS (
          SELECT b.id AS branchId, m.id, m.parentId, 0 AS depth
          FROM branches b INNER JOIN messages m ON m.id = b.headMessageId
          WHERE b.chatId = ?
          UNION ALL
          SELECT c.branchId, m.id, m.parentId, c.depth + 1 FROM messages m
          INNER JOIN chain c ON m.id = c.parentId
          WHERE c.depth < ${MAX_CHAIN}
        )
        SELECT
          b.id,
          b.name,
          b.headMessageId,
          b.isActive,
          b.createdAt,
          COALESCE(counted.messages, 0) AS messageCount
        FROM branches b
        LEFT JOIN (
          SELECT branchId, COUNT(*) AS messages FROM chain GROUP BY branchId
        ) counted ON counted.branchId = b.id
        WHERE b.chatId = ?
        ORDER BY b.createdAt ASC`,
        )
        .all(chatId, chatId),
    );
  }

  async createCheckpoint(checkpoint: CheckpointData): Promise<void> {
    try {
      this.#db
        .prepare(
          `INSERT INTO checkpoints (id, chatId, name, messageId, createdAt)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(chatId, name) DO UPDATE SET
             messageId = excluded.messageId,
             createdAt = excluded.createdAt`,
        )
        .run(
          checkpoint.id,
          checkpoint.chatId,
          checkpoint.name,
          checkpoint.messageId,
          checkpoint.createdAt,
        );
    } catch (error) {
      this.#rethrowMissingChat(error, [checkpoint.chatId]);
    }
  }

  async getCheckpoint(
    chatId: string,
    name: string,
  ): Promise<CheckpointData | undefined> {
    return storedCheckpoint
      .optional()
      .parse(
        this.#db
          .prepare('SELECT * FROM checkpoints WHERE chatId = ? AND name = ?')
          .get(chatId, name),
      );
  }

  async listCheckpoints(chatId: string): Promise<CheckpointInfo[]> {
    return z.array(checkpointInfo).parse(
      this.#db
        .prepare(
          `SELECT id, name, messageId, createdAt
         FROM checkpoints
         WHERE chatId = ?
         ORDER BY createdAt DESC`,
        )
        .all(chatId),
    );
  }

  async deleteCheckpoint(chatId: string, name: string): Promise<void> {
    this.#db
      .prepare('DELETE FROM checkpoints WHERE chatId = ? AND name = ?')
      .run(chatId, name);
  }

  async searchMessages(
    chatId: string,
    { query, roles, limit }: Search,
  ): Promise<SearchResult[]> {
    let sql = `
      SELECT
        m.id,
        m.chatId,
        m.parentId,
        m.name,
        m.type,
        m.data,
        m.createdAt,
        fts.rank,
        snippet(messages_fts, 3, '<mark>', '</mark>', '...', 32) as snippet
      FROM messages_fts fts
      JOIN messages m ON m.id = fts.messageId
      WHERE messages_fts MATCH ?
        AND fts.chatId = ?
    `;
    const params: SQLInputValue[] = [query, chatId];

    if (roles.length > 0) {
      sql += ` AND fts.name IN (${roles.map(() => '?').join(', ')})`;
      params.push(...roles);
    }

    sql += ' ORDER BY fts.rank LIMIT ?';
    params.push(limit);

    const search = this.#db.prepare(sql);
    try {
      return z.array(searchResult).parse(search.all(...params));
    } catch (error) {
      if (isFts5QueryError(error)) {
        throw new SearchQuerySyntaxError(query, { cause: error });
      }
      throw error;
    }
  }

  async getGraph(chatId: string): Promise<StoredGraph> {
    return {
      messages: z.array(graphMessage).parse(
        this.#db
          .prepare(
            `SELECT id, parentId, name, data, createdAt
         FROM messages
         WHERE chatId = ?
         ORDER BY createdAt ASC`,
          )
          .all(chatId),
      ),
      branches: z.array(graphBranch).parse(
        this.#db
          .prepare(
            `SELECT name, headMessageId, isActive
         FROM branches
         WHERE chatId = ?
         ORDER BY createdAt ASC`,
          )
          .all(chatId),
      ),
      checkpoints: z.array(graphCheckpoint).parse(
        this.#db
          .prepare(
            `SELECT name, messageId
         FROM checkpoints
         WHERE chatId = ?
         ORDER BY createdAt ASC`,
          )
          .all(chatId),
      ),
    };
  }

  #write<T>(work: () => T extends PromiseLike<unknown> ? never : T): T {
    return transaction(this.#db, work, { mode: 'immediate' });
  }

  #chat(chatId: string): StoredChatData | undefined {
    return storedChat
      .optional()
      .parse(this.#db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId));
  }

  #index(message: MessageData): void {
    const content = indexedText(message.data);
    const indexed = ftsRowidRow
      .optional()
      .parse(
        this.#sql
          .get`SELECT ftsRowid FROM messages_fts_rowids WHERE messageId = ${message.id}`,
      );
    if (indexed) {
      this.#sql.run(
        ...statement`UPDATE messages_fts
       SET chatId = ${message.chatId}, name = ${message.name}, content = ${content}
       WHERE rowid = ${indexed.ftsRowid}`,
      );
      return;
    }

    const { lastInsertRowid } = this.#sql
      .run`INSERT INTO messages_fts(messageId, chatId, name, content)
       VALUES (${message.id}, ${message.chatId}, ${message.name}, ${content})`;
    this.#sql.run(
      ...statement`INSERT INTO messages_fts_rowids (messageId, ftsRowid)
       VALUES (${message.id}, ${lastInsertRowid})`,
    );
  }

  /** A failed statement does not end a SQLite transaction, so the read works inside the host's one too. */
  #rethrowMissingChat(error: unknown, chatIds: readonly string[]): never {
    if (
      sqliteResultCode(error)?.extendedCode === SQLITE_CONSTRAINT_FOREIGNKEY
    ) {
      const missing = chatIds.find((chatId) => !this.#chat(chatId));
      if (missing !== undefined)
        throw new ChatNotFoundError(missing, { cause: error });
    }
    throw error;
  }
}
