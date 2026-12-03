import type {
  SqlServerDeclaration,
  SqlServerSession,
} from '@zukhruf/schema-drift/sqlserver';
import type { ConnectionPool, Request, Transaction, config } from 'mssql';
import { createRequire } from 'node:module';
import { z } from 'zod';

import { assertSqlIdentifier } from '../sql-identifier.ts';
import { bigintColumn, parseJson, parseJsonObject } from './columns.ts';
import { declaration, fullTextDDL } from './ddl.sqlserver.ts';
import { withSqlServerSchemaLock } from './sqlserver-schema-lock.ts';
import type {
  BranchData,
  BranchInfo,
  ChatData,
  ChatInfo,
  ChatUpdater,
  CheckpointData,
  CheckpointInfo,
  DeleteChatOptions,
  GraphBranch,
  GraphCheckpoint,
  GraphData,
  GraphNode,
  ListChatsOptions,
  MessageData,
  SearchOptions,
  SearchResult,
  StoredChatData,
} from './store.ts';
import { ChatNotFoundError, ContextStore } from './store.ts';

const FOREIGN_KEY_VIOLATION = 547;

// Row shapes as mssql (tedious) returns them for ddl.sqlserver.ts: BIGINT
// arrives as a string (see bigintColumn), INT and COUNT() as numbers, BIT as a
// boolean, and JSON is stored as NVARCHAR.

const chatColumns = z.object({
  id: z.string(),
  userId: z.string(),
  title: z.string().nullable(),
  metadata: z.string().nullable(),
  createdAt: bigintColumn,
  updatedAt: bigintColumn,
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
  createdAt: bigintColumn,
});

const storedMessage = messageColumns.transform(toMessage);

const searchResult = messageColumns
  .extend({ rank: z.number(), snippet: z.string() })
  .transform((row): SearchResult => ({
    message: toMessage(row),
    rank: row.rank,
    snippet: row.snippet,
  }));

const storedBranch = z.object({
  id: z.string(),
  chatId: z.string(),
  name: z.string(),
  headMessageId: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: bigintColumn,
}) satisfies z.ZodType<BranchData>;

const branchRow = z.object({
  id: z.string(),
  name: z.string(),
  headMessageId: z.string().nullable(),
  isActive: z.boolean(),
  createdAt: bigintColumn,
});

const storedCheckpoint = z.object({
  id: z.string(),
  chatId: z.string(),
  name: z.string(),
  messageId: z.string(),
  createdAt: bigintColumn,
}) satisfies z.ZodType<CheckpointData>;

const checkpointInfo = z.object({
  id: z.string(),
  name: z.string(),
  messageId: z.string(),
  createdAt: bigintColumn,
}) satisfies z.ZodType<CheckpointInfo>;

const idRow = z.object({ id: z.string() });

const hasChildrenRow = z.object({ hasChildren: z.number() });

const countRow = z.object({ count: z.number() });

const ftsInstalledRow = z.object({ ftsInstalled: z.number().nullable() });

const graphMessageRow = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  data: z.string(),
  createdAt: bigintColumn,
});

const graphBranch = z.object({
  name: z.string(),
  headMessageId: z.string().nullable(),
  isActive: z.boolean(),
}) satisfies z.ZodType<GraphBranch>;

const graphCheckpoint = z.object({
  name: z.string(),
  messageId: z.string(),
}) satisfies z.ZodType<GraphCheckpoint>;

function toStoredChat(row: z.output<typeof chatColumns>): StoredChatData {
  return {
    id: row.id,
    userId: row.userId,
    title: row.title ?? undefined,
    metadata: row.metadata ? parseJsonObject(row.metadata) : undefined,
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

function bind(
  request: Request,
  parameters: Readonly<Record<string, unknown>>,
): Request {
  for (const [name, value] of Object.entries(parameters)) {
    request.input(name, value);
  }
  return request;
}

/**
 * The @zukhruf/schema-drift session over an mssql pool: queries on the pool,
 * and a transaction of the pool. A host applies a declaration with
 * `declaration.apply(sqlServerSession(pool), ...)`. apply runs with
 * XACT_ABORT on, so an error rolls the transaction back in the server, and
 * mssql then refuses a second rollback: the session rolls back only when the
 * server did not.
 */
export function sqlServerSession(pool: ConnectionPool): SqlServerSession {
  return {
    query: async (sql, parameters) =>
      (await bind(pool.request(), parameters).query(sql)).recordset ?? [],
    transaction: async (work) => {
      const transaction = pool.transaction();
      let aborted = false;
      transaction.on('rollback', (byServer: boolean) => {
        aborted = byServer;
      });
      await transaction.begin();
      try {
        const inner: SqlServerSession = {
          query: async (sql, parameters) =>
            (await bind(transaction.request(), parameters).query(sql))
              .recordset ?? [],
          transaction: async (nested) => nested(inner),
        };
        await work(inner);
        await transaction.commit();
      } catch (error) {
        if (!aborted) await transaction.rollback();
        throw error;
      }
    },
  };
}

export interface SqlServerStoreOptions {
  /**
   * SQL Server connection pool or configuration.
   * Can be a connection string, config object, or existing ConnectionPool.
   */
  pool: config | string | ConnectionPool;
  /**
   * SQL Server schema to scope all tables under.
   * Defaults to 'dbo'.
   */
  schema?: string;
}

/**
 * SQL Server-based context store using graph model.
 *
 * Uses mssql ConnectionPool for connection management.
 * Messages are stored as nodes in a DAG with parentId links.
 *
 * Requires `mssql` package to be installed:
 * ```
 * npm install mssql
 * ```
 */
export class SqlServerContextStore extends ContextStore {
  #pool: ConnectionPool;
  #schema: string;
  #ownsPool: boolean;

  private constructor(options: SqlServerStoreOptions) {
    super();
    const schema = options.schema ?? 'dbo';
    assertSqlIdentifier(schema, 'schema');
    this.#schema = schema;
    const mssql = SqlServerContextStore.#requireMssql();
    if (options.pool instanceof mssql.ConnectionPool) {
      this.#pool = options.pool;
      this.#ownsPool = false;
    } else {
      this.#pool = new mssql.ConnectionPool(options.pool);
      this.#ownsPool = true;
    }
  }

  static #requireMssql(): typeof import('mssql') {
    try {
      const require = createRequire(import.meta.url);
      return require('mssql');
    } catch {
      throw new Error(
        'SqlServerContextStore requires the "mssql" package. Install it with: npm install mssql',
      );
    }
  }

  #t(name: string): string {
    return `[${this.#schema}].[${name}]`;
  }

  /**
   * The schema, tables and indexes of the store, with the ledger of
   * @zukhruf/schema-drift in the same schema. The host applies it with rows
   * 'keep' before the first store opens.
   */
  static declaration(schema = 'dbo'): SqlServerDeclaration {
    return declaration(schema);
  }

  /**
   * Connects a pool it owns, checks the objects of the schema and gives the
   * store. Throws SchemaDriftError when one is missing or stale. The one DDL
   * it runs is the full-text catalog and index, which no declaration holds.
   */
  static async open(
    options: SqlServerStoreOptions,
  ): Promise<SqlServerContextStore> {
    const store = new SqlServerContextStore(options);
    try {
      await store.#open();
    } catch (error) {
      await store.close();
      throw error;
    }
    return store;
  }

  async #open(): Promise<void> {
    if (this.#ownsPool) {
      await this.#pool.connect();
    }
    await declaration(this.#schema).check(sqlServerSession(this.#pool));
    await withSqlServerSchemaLock(
      SqlServerContextStore.#requireMssql(),
      this.#pool,
      this.#schema,
      async () => {
        await this.#pool.request().batch(fullTextDDL(this.#schema));
      },
    );
  }

  /**
   * Execute a function within a transaction.
   * Automatically commits on success or rolls back on error.
   */
  async #useTransaction<T>(
    fn: (transaction: Transaction) => Promise<T>,
  ): Promise<T> {
    const mssql = SqlServerContextStore.#requireMssql();
    const transaction = new mssql.Transaction(this.#pool);
    try {
      await transaction.begin();
      const result = await fn(transaction);
      await transaction.commit();
      return result;
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  /**
   * Execute a query using the pool (no transaction).
   * Converts positional params to SQL Server named params (@p0, @p1, ...).
   */
  async #query(sql: string, params?: unknown[]): Promise<unknown[]> {
    const request = this.#pool.request();

    // Add parameters: @p0, @p1, @p2...
    params?.forEach((value, index) => {
      request.input(`p${index}`, value);
    });

    const result = await request.query(sql);
    return result.recordset;
  }

  /**
   * Execute a query using the pool and parse every returned row.
   */
  async #rows<Row extends z.ZodType>(
    row: Row,
    sql: string,
    params?: unknown[],
  ): Promise<z.output<Row>[]> {
    return z.array(row).parse(await this.#query(sql, params));
  }

  /**
   * Close the pool connection.
   * Call this when done with the store.
   */
  async close(): Promise<void> {
    if (this.#ownsPool) {
      await this.#pool.close();
    }
  }

  // ==========================================================================
  // Chat Operations
  // ==========================================================================

  async createChat(chat: ChatData): Promise<StoredChatData> {
    return this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();

      // Create chat (createdAt and updatedAt are auto-set by SQL Server DEFAULT)
      const request = transaction.request();
      request.input('p0', mssql.NVarChar, chat.id);
      request.input('p1', mssql.NVarChar, chat.userId);
      request.input('p2', mssql.NVarChar, chat.title ?? null);
      request.input(
        'p3',
        mssql.NVarChar,
        chat.metadata ? JSON.stringify(chat.metadata) : null,
      );

      const result = await request.query(`
        INSERT INTO ${this.#t('chats')} (id, userId, title, metadata)
        OUTPUT INSERTED.*
        VALUES (@p0, @p1, @p2, @p3)
      `);

      const created = storedChat.parse(result.recordset[0]);

      // Create "main" branch
      const branchRequest = transaction.request();
      branchRequest.input('p0', mssql.NVarChar, crypto.randomUUID());
      branchRequest.input('p1', mssql.NVarChar, chat.id);
      branchRequest.input('p2', mssql.BigInt, Date.now());

      await branchRequest.query(`
        INSERT INTO ${this.#t('branches')} (id, chatId, name, headMessageId, isActive, createdAt)
        VALUES (@p0, @p1, 'main', NULL, 1, @p2)
      `);

      return created;
    });
  }

  async upsertChat(chat: ChatData): Promise<StoredChatData> {
    return this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();

      // Use MERGE for upsert
      const request = transaction.request();
      request.input('p0', mssql.NVarChar, chat.id);
      request.input('p1', mssql.NVarChar, chat.userId);
      request.input('p2', mssql.NVarChar, chat.title ?? null);
      request.input(
        'p3',
        mssql.NVarChar,
        chat.metadata ? JSON.stringify(chat.metadata) : null,
      );
      request.input('p4', mssql.BigInt, BigInt(Date.now()));

      // MERGE with both MATCHED (no-op update) and NOT MATCHED cases
      // The no-op update triggers OUTPUT for existing rows (same pattern as PostgreSQL's ON CONFLICT)
      const result = await request.query(`
        MERGE ${this.#t('chats')} AS target
        USING (SELECT @p0 AS id, @p1 AS userId, @p2 AS title, @p3 AS metadata) AS source
        ON target.id = source.id
        WHEN MATCHED THEN
          UPDATE SET id = target.id
        WHEN NOT MATCHED THEN
          INSERT (id, userId, title, metadata, createdAt, updatedAt)
          VALUES (source.id, source.userId, source.title, source.metadata, @p4, @p4)
        OUTPUT INSERTED.*;
      `);

      const upserted = storedChat.parse(result.recordset[0]);

      // Ensure "main" branch exists
      const branchRequest = transaction.request();
      branchRequest.input('p0', mssql.NVarChar, crypto.randomUUID());
      branchRequest.input('p1', mssql.NVarChar, chat.id);
      branchRequest.input('p2', mssql.BigInt, Date.now());

      // Check if branch exists, insert if not
      await branchRequest.query(`
        IF NOT EXISTS (SELECT 1 FROM ${this.#t('branches')} WHERE chatId = @p1 AND name = 'main')
        BEGIN
          INSERT INTO ${this.#t('branches')} (id, chatId, name, headMessageId, isActive, createdAt)
          VALUES (@p0, @p1, 'main', NULL, 1, @p2)
        END
      `);

      return upserted;
    });
  }

  async getChat(chatId: string): Promise<StoredChatData | undefined> {
    const [chat] = await this.#rows(
      storedChat,
      `SELECT * FROM ${this.#t('chats')} WHERE id = @p0`,
      [chatId],
    );
    return chat;
  }

  async #rethrowMissingChat(error: unknown, chatId: string): Promise<never> {
    if (
      Error.isError(error) &&
      'number' in error &&
      error.number === FOREIGN_KEY_VIOLATION &&
      !(await this.getChat(chatId))
    ) {
      throw new ChatNotFoundError(chatId, { cause: error });
    }
    throw error;
  }

  async updateChat(
    chatId: string,
    update: ChatUpdater,
  ): Promise<StoredChatData> {
    return this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();
      const read = transaction.request();
      read.input('chatId', mssql.NVarChar, chatId);
      const result = await read.query(`
        SELECT *
        FROM ${this.#t('chats')} WITH (UPDLOCK, HOLDLOCK)
        WHERE id = @chatId;
      `);
      const current = storedChat.optional().parse(result.recordset[0]);
      if (!current) {
        throw new ChatNotFoundError(chatId);
      }

      const updates = update(current);
      if (updates === undefined) return current;

      const setClauses = [
        "updatedAt = DATEDIFF_BIG(ms, '1970-01-01', GETUTCDATE())",
      ];
      let paramIndex = 0;
      const write = transaction.request();
      if (updates.title !== undefined) {
        const name = `p${paramIndex++}`;
        setClauses.push(`title = @${name}`);
        write.input(name, mssql.NVarChar, updates.title);
      }
      if (updates.metadata !== undefined) {
        const name = `p${paramIndex}`;
        setClauses.push(`metadata = @${name}`);
        write.input(name, mssql.NVarChar, JSON.stringify(updates.metadata));
      }
      write.input('chatId', mssql.NVarChar, chatId);

      const updated = await write.query(`
        UPDATE ${this.#t('chats')}
        SET ${setClauses.join(', ')}
        OUTPUT INSERTED.*
        WHERE id = @chatId;
      `);
      return storedChat.parse(updated.recordset[0]);
    });
  }

  async listChats(options?: ListChatsOptions): Promise<ChatInfo[]> {
    const params: unknown[] = [];
    const whereClauses: string[] = [];
    let paramIndex = 0;

    // Build WHERE clause for userId filter
    if (options?.userId) {
      whereClauses.push(`c.userId = @p${paramIndex++}`);
      params.push(options.userId);
    }

    // Build WHERE clause for metadata filter (exact match on top-level field)
    // Use JSON_VALUE for NVARCHAR(MAX) JSON comparison
    if (options?.metadata) {
      whereClauses.push(
        `JSON_VALUE(c.metadata, '$.' + @p${paramIndex}) = @p${paramIndex + 1}`,
      );
      params.push(options.metadata.key);
      params.push(String(options.metadata.value));
      paramIndex += 2;
    }

    const whereClause =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    // Build pagination clause
    let paginationClause = '';
    if (options?.limit !== undefined) {
      paginationClause = ` OFFSET @p${paramIndex} ROWS FETCH NEXT @p${paramIndex + 1} ROWS ONLY`;
      params.push(options.offset ?? 0);
      params.push(options.limit);
    }

    return this.#rows(
      chatInfo,
      `SELECT
        c.id,
        c.userId,
        c.title,
        c.metadata,
        c.createdAt,
        c.updatedAt,
        COUNT(DISTINCT m.id) as messageCount,
        COUNT(DISTINCT b.id) as branchCount
      FROM ${this.#t('chats')} c
      LEFT JOIN ${this.#t('messages')} m ON m.chatId = c.id
      LEFT JOIN ${this.#t('branches')} b ON b.chatId = c.id
      ${whereClause}
      GROUP BY c.id, c.userId, c.title, c.metadata, c.createdAt, c.updatedAt
      ORDER BY c.updatedAt DESC${paginationClause}`,
      params,
    );
  }

  async deleteChat(
    chatId: string,
    options?: DeleteChatOptions,
  ): Promise<boolean> {
    return this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();

      // Build the delete query with optional userId check
      const request = transaction.request();
      request.input('p0', mssql.NVarChar, chatId);

      let sql = `DELETE FROM ${this.#t('chats')} WHERE id = @p0`;
      if (options?.userId !== undefined) {
        request.input('p1', mssql.NVarChar, options.userId);
        sql += ' AND userId = @p1';
      }

      // CASCADE handles messages, branches, checkpoints, and messages_fts
      const result = await request.query(sql);
      return (result.rowsAffected[0] ?? 0) > 0;
    });
  }

  // ==========================================================================
  // Message Operations (Graph Nodes)
  // ==========================================================================

  async addMessage(message: MessageData): Promise<void> {
    // Prevent circular reference - a message cannot be its own parent
    if (message.parentId === message.id) {
      throw new Error(`Message ${message.id} cannot be its own parent`);
    }

    await this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();

      // Upsert message using MERGE
      const request = transaction.request();
      request.input('p0', mssql.NVarChar, message.id);
      request.input('p1', mssql.NVarChar, message.chatId);
      request.input('p2', mssql.NVarChar, message.parentId);
      request.input('p3', mssql.NVarChar, message.name);
      request.input('p4', mssql.NVarChar, message.type ?? null);
      request.input('p5', mssql.NVarChar, JSON.stringify(message.data));
      request.input('p6', mssql.BigInt, message.createdAt);

      await request.query(`
        MERGE ${this.#t('messages')} AS target
        USING (SELECT @p0 AS id) AS source
        ON target.id = source.id
        WHEN MATCHED THEN
          UPDATE SET name = @p3, type = @p4, data = @p5
        WHEN NOT MATCHED THEN
          INSERT (id, chatId, parentId, name, type, data, createdAt)
          VALUES (@p0, @p1, @p2, @p3, @p4, @p5, @p6);
      `);

      // Index in FTS for search
      const content =
        typeof message.data === 'string'
          ? message.data
          : JSON.stringify(message.data);

      // Upsert FTS entry
      const ftsRequest = transaction.request();
      ftsRequest.input('p0', mssql.NVarChar, message.id);
      ftsRequest.input('p1', mssql.NVarChar, message.chatId);
      ftsRequest.input('p2', mssql.NVarChar, message.name);
      ftsRequest.input('p3', mssql.NVarChar, content);

      await ftsRequest.query(`
        MERGE ${this.#t('messages_fts')} AS target
        USING (SELECT @p0 AS messageId) AS source
        ON target.messageId = source.messageId
        WHEN MATCHED THEN
          UPDATE SET chatId = @p1, name = @p2, content = @p3
        WHEN NOT MATCHED THEN
          INSERT (messageId, chatId, name, content)
          VALUES (@p0, @p1, @p2, @p3);
      `);
    }).catch((error) => this.#rethrowMissingChat(error, message.chatId));
  }

  async setMessageParent(
    messageId: string,
    parentId: string | null,
  ): Promise<void> {
    if (parentId === messageId) {
      throw new Error(`Message ${messageId} cannot be its own parent`);
    }
    const rows = await this.#rows(
      idRow,
      `UPDATE ${this.#t('messages')} SET parentId = @p0
       OUTPUT INSERTED.id
       WHERE id = @p1`,
      [parentId, messageId],
    );
    if (rows.length === 0) {
      throw new Error(`Message ${messageId} not found`);
    }
  }

  async getMessage(messageId: string): Promise<MessageData | undefined> {
    const [message] = await this.#rows(
      storedMessage,
      `SELECT * FROM ${this.#t('messages')} WHERE id = @p0`,
      [messageId],
    );
    return message;
  }

  async getMessageChain(headId: string): Promise<MessageData[]> {
    // Walk up the parent chain using recursive CTE with depth tracking
    // The CTE walks from head (newest) to root (oldest), so we track depth
    // and order by depth DESC to get chronological order (root first)
    // Depth limit of 10000 prevents infinite loops from circular references
    return this.#rows(
      storedMessage,
      `WITH chain AS (
        SELECT *, 0 as depth FROM ${this.#t('messages')} WHERE id = @p0
        UNION ALL
        SELECT m.*, c.depth + 1 FROM ${this.#t('messages')} m
        INNER JOIN chain c ON m.id = c.parentId
        WHERE c.depth < 10000
      )
      SELECT * FROM chain
      ORDER BY depth DESC`,
      [headId],
    );
  }

  async hasChildren(messageId: string): Promise<boolean> {
    const [row] = await this.#rows(
      hasChildrenRow,
      `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#t('messages')} WHERE parentId = @p0) THEN 1 ELSE 0 END as hasChildren`,
      [messageId],
    );
    return row.hasChildren === 1;
  }

  async getMessages(chatId: string): Promise<MessageData[]> {
    if (!(await this.getChat(chatId))) {
      throw new ChatNotFoundError(chatId);
    }

    const activeBranch = await this.getActiveBranch(chatId);
    if (!activeBranch?.headMessageId) {
      return [];
    }

    return this.getMessageChain(activeBranch.headMessageId);
  }

  // ==========================================================================
  // Branch Operations
  // ==========================================================================

  async createBranch(branch: BranchData): Promise<void> {
    await this.#query(
      `INSERT INTO ${this.#t('branches')} (id, chatId, name, headMessageId, isActive, createdAt)
       VALUES (@p0, @p1, @p2, @p3, @p4, @p5)`,
      [
        branch.id,
        branch.chatId,
        branch.name,
        branch.headMessageId,
        branch.isActive ? 1 : 0,
        branch.createdAt,
      ],
    ).catch((error) => this.#rethrowMissingChat(error, branch.chatId));
  }

  async getBranch(
    chatId: string,
    name: string,
  ): Promise<BranchData | undefined> {
    const [branch] = await this.#rows(
      storedBranch,
      `SELECT * FROM ${this.#t('branches')} WHERE chatId = @p0 AND name = @p1`,
      [chatId, name],
    );
    return branch;
  }

  async getActiveBranch(chatId: string): Promise<BranchData | undefined> {
    const [branch] = await this.#rows(
      storedBranch,
      `SELECT * FROM ${this.#t('branches')} WHERE chatId = @p0 AND isActive = 1`,
      [chatId],
    );
    return branch;
  }

  async setActiveBranch(chatId: string, branchId: string): Promise<void> {
    await this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();

      // Deactivate all branches for this chat
      const deactivateRequest = transaction.request();
      deactivateRequest.input('p0', mssql.NVarChar, chatId);
      await deactivateRequest.query(
        `UPDATE ${this.#t('branches')} SET isActive = 0 WHERE chatId = @p0`,
      );

      // Activate the specified branch
      const activateRequest = transaction.request();
      activateRequest.input('p0', mssql.NVarChar, branchId);
      await activateRequest.query(
        `UPDATE ${this.#t('branches')} SET isActive = 1 WHERE id = @p0`,
      );
    });
  }

  async updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
  ): Promise<boolean> {
    const rows = await this.#rows(
      idRow,
      `UPDATE ${this.#t('branches')} SET headMessageId = @p0
       OUTPUT INSERTED.id
       WHERE id = @p1
         AND (headMessageId = @p2 OR (headMessageId IS NULL AND @p2 IS NULL))`,
      [messageId, branchId, expectedHeadMessageId],
    );
    return rows.length > 0;
  }

  async listBranches(chatId: string): Promise<BranchInfo[]> {
    // Get branches with message count by walking the chain
    const branches = await this.#rows(
      branchRow,
      `SELECT
        id,
        name,
        headMessageId,
        isActive,
        createdAt
      FROM ${this.#t('branches')}
      WHERE chatId = @p0
      ORDER BY createdAt ASC`,
      [chatId],
    );

    // For each branch, count messages in the chain
    const result: BranchInfo[] = [];
    for (const branch of branches) {
      result.push({
        id: branch.id,
        name: branch.name,
        headMessageId: branch.headMessageId,
        isActive: branch.isActive,
        messageCount: branch.headMessageId
          ? await this.#countChain(branch.headMessageId)
          : 0,
        createdAt: branch.createdAt,
      });
    }

    return result;
  }

  async #countChain(headMessageId: string): Promise<number> {
    const [row] = await this.#rows(
      countRow,
      `WITH chain AS (
        SELECT id, parentId FROM ${this.#t('messages')} WHERE id = @p0
        UNION ALL
        SELECT m.id, m.parentId FROM ${this.#t('messages')} m
        INNER JOIN chain c ON m.id = c.parentId
      )
      SELECT COUNT(*) as count FROM chain`,
      [headMessageId],
    );
    return row.count;
  }

  // ==========================================================================
  // Checkpoint Operations
  // ==========================================================================

  async createCheckpoint(checkpoint: CheckpointData): Promise<void> {
    await this.#useTransaction(async (transaction) => {
      const mssql = SqlServerContextStore.#requireMssql();

      const request = transaction.request();
      request.input('p0', mssql.NVarChar, checkpoint.id);
      request.input('p1', mssql.NVarChar, checkpoint.chatId);
      request.input('p2', mssql.NVarChar, checkpoint.name);
      request.input('p3', mssql.NVarChar, checkpoint.messageId);
      request.input('p4', mssql.BigInt, checkpoint.createdAt);

      // Upsert using MERGE
      await request.query(`
        MERGE ${this.#t('checkpoints')} AS target
        USING (SELECT @p1 AS chatId, @p2 AS name) AS source
        ON target.chatId = source.chatId AND target.name = source.name
        WHEN MATCHED THEN
          UPDATE SET messageId = @p3, createdAt = @p4
        WHEN NOT MATCHED THEN
          INSERT (id, chatId, name, messageId, createdAt)
          VALUES (@p0, @p1, @p2, @p3, @p4);
      `);
    }).catch((error) => this.#rethrowMissingChat(error, checkpoint.chatId));
  }

  async getCheckpoint(
    chatId: string,
    name: string,
  ): Promise<CheckpointData | undefined> {
    const [checkpoint] = await this.#rows(
      storedCheckpoint,
      `SELECT * FROM ${this.#t('checkpoints')} WHERE chatId = @p0 AND name = @p1`,
      [chatId, name],
    );
    return checkpoint;
  }

  async listCheckpoints(chatId: string): Promise<CheckpointInfo[]> {
    return this.#rows(
      checkpointInfo,
      `SELECT id, name, messageId, createdAt
       FROM ${this.#t('checkpoints')}
       WHERE chatId = @p0
       ORDER BY createdAt DESC`,
      [chatId],
    );
  }

  async deleteCheckpoint(chatId: string, name: string): Promise<void> {
    await this.#query(
      `DELETE FROM ${this.#t('checkpoints')} WHERE chatId = @p0 AND name = @p1`,
      [chatId, name],
    );
  }

  // ==========================================================================
  // Search Operations
  // ==========================================================================

  async searchMessages(
    chatId: string,
    query: string,
    options?: SearchOptions,
  ): Promise<SearchResult[]> {
    const limit = options?.limit ?? 20;
    const roles = options?.roles;

    // Check if FTS is available - if not, fall back to LIKE search
    const ftsCheck = await this.#rows(
      ftsInstalledRow,
      `SELECT CAST(SERVERPROPERTY('IsFullTextInstalled') AS INT) as ftsInstalled`,
    );
    const ftsAvailable = ftsCheck[0]?.ftsInstalled === 1;

    if (ftsAvailable) {
      // Use CONTAINSTABLE for full-text search
      // Note: SQL Server FTS doesn't have ts_headline, so we use SUBSTRING for snippet
      let sql = `
        SELECT
          m.id,
          m.chatId,
          m.parentId,
          m.name,
          m.type,
          m.data,
          m.createdAt,
          ct.RANK as rank,
          SUBSTRING(fts.content, 1, 200) as snippet
        FROM ${this.#t('messages_fts')} fts
        INNER JOIN CONTAINSTABLE(${this.#t('messages_fts')}, content, @p0) ct
          ON fts.messageId = ct.[KEY]
        INNER JOIN ${this.#t('messages')} m ON m.id = fts.messageId
        WHERE fts.chatId = @p1
      `;

      const params: unknown[] = [query, chatId];
      let paramIndex = 2;

      if (roles && roles.length > 0) {
        const placeholders = roles.map(() => `@p${paramIndex++}`).join(', ');
        sql += ` AND fts.name IN (${placeholders})`;
        params.push(...roles);
      }

      sql += ` ORDER BY ct.RANK DESC OFFSET 0 ROWS FETCH NEXT @p${paramIndex} ROWS ONLY`;
      params.push(limit);

      return this.#rows(searchResult, sql, params);
    } else {
      // Fallback to LIKE search when FTS is not installed
      let sql = `
        SELECT
          m.id,
          m.chatId,
          m.parentId,
          m.name,
          m.type,
          m.data,
          m.createdAt,
          1 as rank,
          SUBSTRING(fts.content, 1, 200) as snippet
        FROM ${this.#t('messages_fts')} fts
        INNER JOIN ${this.#t('messages')} m ON m.id = fts.messageId
        WHERE fts.chatId = @p0 AND fts.content LIKE '%' + @p1 + '%'
      `;

      const params: unknown[] = [chatId, query];
      let paramIndex = 2;

      if (roles && roles.length > 0) {
        const placeholders = roles.map(() => `@p${paramIndex++}`).join(', ');
        sql += ` AND fts.name IN (${placeholders})`;
        params.push(...roles);
      }

      sql += ` ORDER BY m.createdAt DESC OFFSET 0 ROWS FETCH NEXT @p${paramIndex} ROWS ONLY`;
      params.push(limit);

      return this.#rows(searchResult, sql, params);
    }
  }

  // ==========================================================================
  // Visualization Operations
  // ==========================================================================

  async getGraph(chatId: string): Promise<GraphData> {
    // Get all messages for complete graph
    const messageRows = await this.#rows(
      graphMessageRow,
      `SELECT id, parentId, name, data, createdAt
       FROM ${this.#t('messages')}
       WHERE chatId = @p0
       ORDER BY createdAt ASC`,
      [chatId],
    );

    const nodes: GraphNode[] = messageRows.map((row) => {
      const data = parseJson(row.data);
      const content = typeof data === 'string' ? data : JSON.stringify(data);
      return {
        id: row.id,
        parentId: row.parentId,
        role: row.name,
        content: content.length > 50 ? content.slice(0, 50) + '...' : content,
        createdAt: row.createdAt,
      };
    });

    // Get all branches
    const branches = await this.#rows(
      graphBranch,
      `SELECT name, headMessageId, isActive
       FROM ${this.#t('branches')}
       WHERE chatId = @p0
       ORDER BY createdAt ASC`,
      [chatId],
    );

    // Get all checkpoints
    const checkpoints = await this.#rows(
      graphCheckpoint,
      `SELECT name, messageId
       FROM ${this.#t('checkpoints')}
       WHERE chatId = @p0
       ORDER BY createdAt ASC`,
      [chatId],
    );

    return {
      chatId,
      nodes,
      branches,
      checkpoints,
    };
  }
}
