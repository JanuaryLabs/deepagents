import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import {
  PostgresForeignKeyConstraintViolationError,
  type PostgresParameter,
} from '@zukhruf/sql/postgres';
import type { Pool } from 'pg';
import { z } from 'zod';

import { bigintColumn, jsonObject } from './columns.ts';
import { declaration } from './ddl.postgres.ts';
import { PostgresStoreDatabase } from './postgres-store-database.ts';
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

/** pg's error, which @zukhruf/sql keeps as the cause of its own: the constraint that refused the statement. */
const violation = z.object({ constraint: z.string() });

/**
 * Rethrows the failure of a statement, as the absence of the chat when the
 * foreign key of `table` to `chats` refused it. It reads no table: the failure
 * also ended the transaction of a bound store. pg's error names the constraint
 * and its table, but the referenced table only in the text of `detail`, which
 * follows the server's language. Postgres names the key
 * `<table>_chatid_fkey`, and adds a number when that name is taken, as it is
 * while schema-drift rebuilds the table.
 */
function rethrowMissingChat(
  error: unknown,
  table: 'messages' | 'branches' | 'checkpoints',
  chatId: string,
): never {
  if (
    error instanceof PostgresForeignKeyConstraintViolationError &&
    new RegExp(`^${table}_chatid_fkey\\d*$`).test(
      violation.safeParse(error.cause).data?.constraint ?? '',
    )
  ) {
    throw new ChatNotFoundError(chatId, { cause: error });
  }
  throw error;
}

// Row shapes as pg returns them for ddl.postgres.ts: unquoted identifiers fold
// to lowercase, BIGINT and COUNT() arrive as strings (see bigintColumn), JSONB
// arrives parsed, and BOOLEAN as a boolean.

const chatColumns = z.object({
  id: z.string(),
  userid: z.string(),
  title: z.string().nullable(),
  metadata: jsonObject.nullable(),
  createdat: bigintColumn,
  updatedat: bigintColumn,
});

const storedChat = chatColumns.transform(toStoredChat);

const chatInfo = chatColumns
  .extend({ messagecount: bigintColumn, branchcount: bigintColumn })
  .transform((row): ChatInfo => ({
    ...toStoredChat(row),
    messageCount: row.messagecount,
    branchCount: row.branchcount,
  }));

const messageColumns = z.object({
  id: z.string(),
  chatid: z.string(),
  parentid: z.string().nullable(),
  name: z.string(),
  type: z.string().nullable(),
  data: z.unknown(),
  createdat: bigintColumn,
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
    chatid: z.string(),
    name: z.string(),
    headmessageid: z.string().nullable(),
    isactive: z.boolean(),
    createdat: bigintColumn,
  })
  .transform((row): BranchData => ({
    id: row.id,
    chatId: row.chatid,
    name: row.name,
    headMessageId: row.headmessageid,
    isActive: row.isactive,
    createdAt: row.createdat,
  }));

const branchRow = z.object({
  id: z.string(),
  name: z.string(),
  headmessageid: z.string().nullable(),
  isactive: z.boolean(),
  createdat: bigintColumn,
});

const storedCheckpoint = z
  .object({
    id: z.string(),
    chatid: z.string(),
    name: z.string(),
    messageid: z.string(),
    createdat: bigintColumn,
  })
  .transform((row): CheckpointData => ({
    id: row.id,
    chatId: row.chatid,
    name: row.name,
    messageId: row.messageid,
    createdAt: row.createdat,
  }));

const checkpointInfo = z
  .object({
    id: z.string(),
    name: z.string(),
    messageid: z.string(),
    createdat: bigintColumn,
  })
  .transform((row): CheckpointInfo => ({
    id: row.id,
    name: row.name,
    messageId: row.messageid,
    createdAt: row.createdat,
  }));

const idRow = z.object({ id: z.string() });

const existsRow = z.object({ exists: z.boolean() });

const countRow = z.object({ count: bigintColumn });

const graphMessageRow = z.object({
  id: z.string(),
  parentid: z.string().nullable(),
  name: z.string(),
  data: z.unknown(),
  createdat: bigintColumn,
});

const graphBranch = z
  .object({
    name: z.string(),
    headmessageid: z.string().nullable(),
    isactive: z.boolean(),
  })
  .transform((row): GraphBranch => ({
    name: row.name,
    headMessageId: row.headmessageid,
    isActive: row.isactive,
  }));

const graphCheckpoint = z
  .object({ name: z.string(), messageid: z.string() })
  .transform((row): GraphCheckpoint => ({
    name: row.name,
    messageId: row.messageid,
  }));

function toStoredChat(row: z.output<typeof chatColumns>): StoredChatData {
  return {
    id: row.id,
    userId: row.userid,
    title: row.title ?? undefined,
    metadata: row.metadata ?? undefined,
    createdAt: row.createdat,
    updatedAt: row.updatedat,
  };
}

function toMessage(row: z.output<typeof messageColumns>): MessageData {
  return {
    id: row.id,
    chatId: row.chatid,
    parentId: row.parentid,
    name: row.name,
    type: row.type ?? undefined,
    data: row.data,
    createdAt: row.createdat,
  };
}

export interface PostgresStoreOptions {
  /** The host's pool; the store borrows it and never ends it. */
  pool: Pool;
  /**
   * PostgreSQL schema to scope all tables under.
   * Defaults to 'public'.
   */
  schema?: string;
}

/**
 * PostgreSQL-based context store using graph model.
 *
 * Messages are stored as nodes in a DAG with parentId links. The host creates
 * the `pg` Pool and ends it after its last store is done.
 */
export class PostgresContextStore extends ContextStore {
  readonly #database: PostgresStoreDatabase;

  private constructor(database: PostgresStoreDatabase) {
    super();
    this.#database = database;
  }

  /**
   * The schema, tables and indexes of the store, with the ledger of
   * @zukhruf/schema-drift in the same schema. The host applies it with rows
   * 'keep' before the first store opens.
   */
  static declaration(schema = 'public'): PostgresDeclaration {
    return declaration(schema);
  }

  /**
   * Checks the objects of the schema and gives the store. Throws
   * SchemaDriftError when one is missing or stale, and runs no DDL.
   */
  static async open(
    options: PostgresStoreOptions,
  ): Promise<PostgresContextStore> {
    const database = new PostgresStoreDatabase(options.pool, options.schema);
    await database.check(declaration(database.schema));
    return new PostgresContextStore(database);
  }

  /** A view of this store whose reads and writes run inside `tx`. */
  bind(tx: PostgresDatabaseTransaction): PostgresContextStore {
    return new PostgresContextStore(this.#database.bind(tx));
  }

  // ==========================================================================
  // Chat Operations
  // ==========================================================================

  async createChat(chat: ChatData): Promise<StoredChatData> {
    return this.#database.transaction(async (tx) => {
      const [row] = await tx.queryable.query(
        `INSERT INTO ${this.#database.table('chats')} (id, userId, title, metadata)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [
          chat.id,
          chat.userId,
          chat.title ?? null,
          chat.metadata ? JSON.stringify(chat.metadata) : null,
        ],
      );
      const created = storedChat.parse(row);

      await tx.queryable.query(
        `INSERT INTO ${this.#database.table('branches')} (id, chatId, name, headMessageId, isActive, createdAt)
         VALUES ($1, $2, 'main', NULL, TRUE, $3)`,
        [crypto.randomUUID(), chat.id, Date.now()],
      );

      return created;
    });
  }

  async upsertChat(chat: ChatData): Promise<StoredChatData> {
    return this.#database.transaction(async (tx) => {
      const [row] = await tx.queryable.query(
        `INSERT INTO ${this.#database.table('chats')} (id, userId, title, metadata)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(id) DO UPDATE SET id = EXCLUDED.id
         RETURNING *`,
        [
          chat.id,
          chat.userId,
          chat.title ?? null,
          chat.metadata ? JSON.stringify(chat.metadata) : null,
        ],
      );
      const upserted = storedChat.parse(row);

      await tx.queryable.query(
        `INSERT INTO ${this.#database.table('branches')} (id, chatId, name, headMessageId, isActive, createdAt)
         VALUES ($1, $2, 'main', NULL, TRUE, $3)
         ON CONFLICT(chatId, name) DO NOTHING`,
        [crypto.randomUUID(), chat.id, Date.now()],
      );

      return upserted;
    });
  }

  async getChat(chatId: string): Promise<StoredChatData | undefined> {
    const [chat] = await this.#database.rows(
      storedChat,
      `SELECT * FROM ${this.#database.table('chats')} WHERE id = $1`,
      [chatId],
    );
    return chat;
  }

  async updateChat(
    chatId: string,
    update: ChatUpdater,
  ): Promise<StoredChatData> {
    return this.#database.transaction(async (tx) => {
      const [row] = await tx.queryable.query(
        `SELECT * FROM ${this.#database.table('chats')} WHERE id = $1 FOR UPDATE`,
        [chatId],
      );
      const current = storedChat.optional().parse(row);
      if (!current) {
        throw new ChatNotFoundError(chatId);
      }

      const updates = update(current);
      if (updates === undefined) return current;

      const setClauses = [
        'updatedAt = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT',
      ];
      const params: PostgresParameter[] = [];
      let paramIndex = 1;
      if (updates.title !== undefined) {
        setClauses.push(`title = $${paramIndex++}`);
        params.push(updates.title);
      }
      if (updates.metadata !== undefined) {
        setClauses.push(`metadata = $${paramIndex++}`);
        params.push(JSON.stringify(updates.metadata));
      }
      params.push(chatId);

      const [updated] = await tx.queryable.query(
        `UPDATE ${this.#database.table('chats')} SET ${setClauses.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
        params,
      );
      return storedChat.parse(updated);
    });
  }

  async listChats(options?: ListChatsOptions): Promise<ChatInfo[]> {
    const params: PostgresParameter[] = [];
    const whereClauses: string[] = [];
    let paramIndex = 1;

    if (options?.userId !== undefined && options.userId !== '') {
      whereClauses.push(`c.userId = $${paramIndex++}`);
      params.push(options.userId);
    }

    if (options?.metadata) {
      const keyParam = paramIndex++;
      const valueParam = paramIndex++;
      whereClauses.push(`c.metadata->$${keyParam} = $${valueParam}::jsonb`);
      params.push(options.metadata.key);
      params.push(JSON.stringify(options.metadata.value));
    }

    const whereClause =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    let limitClause = '';
    if (options?.limit !== undefined) {
      limitClause = ` LIMIT $${paramIndex++}`;
      params.push(options.limit);
      if (options.offset !== undefined) {
        limitClause += ` OFFSET $${paramIndex}`;
        params.push(options.offset);
      }
    }

    return this.#database.rows(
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
      FROM ${this.#database.table('chats')} c
      LEFT JOIN ${this.#database.table('messages')} m ON m.chatId = c.id
      LEFT JOIN ${this.#database.table('branches')} b ON b.chatId = c.id
      ${whereClause}
      GROUP BY c.id
      ORDER BY c.updatedAt DESC${limitClause}`,
      params,
    );
  }

  async deleteChat(
    chatId: string,
    options?: DeleteChatOptions,
  ): Promise<boolean> {
    return this.#database.transaction(async (tx) => {
      let sql = `DELETE FROM ${this.#database.table('chats')} WHERE id = $1`;
      const params: PostgresParameter[] = [chatId];

      if (options?.userId !== undefined) {
        sql += ' AND userId = $2';
        params.push(options.userId);
      }

      const deleted = await tx.queryable.query(`${sql} RETURNING id`, params);
      return deleted.length > 0;
    });
  }

  // ==========================================================================
  // Message Operations (Graph Nodes)
  // ==========================================================================

  async addMessage(message: MessageData): Promise<void> {
    if (message.parentId === message.id) {
      throw new Error(`Message ${message.id} cannot be its own parent`);
    }

    await this.#database
      .transaction(async (tx) => {
        await tx.queryable.query(
          `INSERT INTO ${this.#database.table('messages')} (id, chatId, parentId, name, type, data, createdAt)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT(id) DO UPDATE SET
           name = EXCLUDED.name,
           type = EXCLUDED.type,
           data = EXCLUDED.data`,
          [
            message.id,
            message.chatId,
            message.parentId,
            message.name,
            message.type ?? null,
            JSON.stringify(message.data),
            message.createdAt,
          ],
        );

        const content =
          typeof message.data === 'string'
            ? message.data
            : JSON.stringify(message.data);

        await tx.queryable.query(
          `INSERT INTO ${this.#database.table('messages_fts')} (messageId, chatId, name, content)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(messageId) DO UPDATE SET
           chatId = EXCLUDED.chatId,
           name = EXCLUDED.name,
           content = EXCLUDED.content`,
          [message.id, message.chatId, message.name, content],
        );
      })
      .catch((error: unknown) =>
        rethrowMissingChat(error, 'messages', message.chatId),
      );
  }

  async setMessageParent(
    messageId: string,
    parentId: string | null,
  ): Promise<void> {
    if (parentId === messageId) {
      throw new Error(`Message ${messageId} cannot be its own parent`);
    }
    const rows = await this.#database.rows(
      idRow,
      `UPDATE ${this.#database.table('messages')} SET parentId = $1 WHERE id = $2 RETURNING id`,
      [parentId, messageId],
    );
    if (rows.length === 0) {
      throw new Error(`Message ${messageId} not found`);
    }
  }

  async getMessage(messageId: string): Promise<MessageData | undefined> {
    const [message] = await this.#database.rows(
      storedMessage,
      `SELECT * FROM ${this.#database.table('messages')} WHERE id = $1`,
      [messageId],
    );
    return message;
  }

  async getMessageChain(headId: string): Promise<MessageData[]> {
    return this.#database.rows(
      storedMessage,
      `WITH RECURSIVE chain AS (
        SELECT *, 0 as depth FROM ${this.#database.table('messages')} WHERE id = $1
        UNION ALL
        SELECT m.*, c.depth + 1 FROM ${this.#database.table('messages')} m
        INNER JOIN chain c ON m.id = c.parentId
        WHERE c.depth < 10000
      )
      SELECT * FROM chain
      ORDER BY depth DESC`,
      [headId],
    );
  }

  async hasChildren(messageId: string): Promise<boolean> {
    const [row] = await this.#database.rows(
      existsRow,
      `SELECT EXISTS(SELECT 1 FROM ${this.#database.table('messages')} WHERE parentId = $1) as exists`,
      [messageId],
    );
    return row.exists;
  }

  async getMessages(chatId: string): Promise<MessageData[]> {
    if (!(await this.getChat(chatId))) {
      throw new ChatNotFoundError(chatId);
    }

    const activeBranch = await this.getActiveBranch(chatId);
    if (
      activeBranch?.headMessageId === undefined ||
      activeBranch.headMessageId === null ||
      activeBranch.headMessageId === ''
    ) {
      return [];
    }

    return this.getMessageChain(activeBranch.headMessageId);
  }

  // ==========================================================================
  // Branch Operations
  // ==========================================================================

  async createBranch(branch: BranchData): Promise<void> {
    await this.#database
      .query(
        `INSERT INTO ${this.#database.table('branches')} (id, chatId, name, headMessageId, isActive, createdAt)
       VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          branch.id,
          branch.chatId,
          branch.name,
          branch.headMessageId,
          branch.isActive,
          branch.createdAt,
        ],
      )
      .catch((error: unknown) =>
        rethrowMissingChat(error, 'branches', branch.chatId),
      );
  }

  async getBranch(
    chatId: string,
    name: string,
  ): Promise<BranchData | undefined> {
    const [branch] = await this.#database.rows(
      storedBranch,
      `SELECT * FROM ${this.#database.table('branches')} WHERE chatId = $1 AND name = $2`,
      [chatId, name],
    );
    return branch;
  }

  async getActiveBranch(chatId: string): Promise<BranchData | undefined> {
    const [branch] = await this.#database.rows(
      storedBranch,
      `SELECT * FROM ${this.#database.table('branches')} WHERE chatId = $1 AND isActive = TRUE`,
      [chatId],
    );
    return branch;
  }

  async setActiveBranch(chatId: string, branchId: string): Promise<void> {
    await this.#database.transaction(async (tx) => {
      await tx.queryable.query(
        `UPDATE ${this.#database.table('branches')} SET isActive = FALSE WHERE chatId = $1`,
        [chatId],
      );

      await tx.queryable.query(
        `UPDATE ${this.#database.table('branches')} SET isActive = TRUE WHERE id = $1`,
        [branchId],
      );
    });
  }

  async updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
  ): Promise<boolean> {
    const rows = await this.#database.rows(
      idRow,
      `UPDATE ${this.#database.table('branches')} SET headMessageId = $1
       WHERE id = $2 AND headMessageId IS NOT DISTINCT FROM $3
       RETURNING id`,
      [messageId, branchId, expectedHeadMessageId],
    );
    return rows.length > 0;
  }

  async listBranches(chatId: string): Promise<BranchInfo[]> {
    const branches = await this.#database.rows(
      branchRow,
      `SELECT
        id,
        name,
        headMessageId,
        isActive,
        createdAt
      FROM ${this.#database.table('branches')}
      WHERE chatId = $1
      ORDER BY createdAt ASC`,
      [chatId],
    );

    const result: BranchInfo[] = [];
    for (const branch of branches) {
      result.push({
        id: branch.id,
        name: branch.name,
        headMessageId: branch.headmessageid,
        isActive: branch.isactive,
        messageCount:
          branch.headmessageid !== null && branch.headmessageid !== ''
            ? await this.#countChain(branch.headmessageid)
            : 0,
        createdAt: branch.createdat,
      });
    }

    return result;
  }

  async #countChain(headMessageId: string): Promise<number> {
    const [row] = await this.#database.rows(
      countRow,
      `WITH RECURSIVE chain AS (
        SELECT id, parentId FROM ${this.#database.table('messages')} WHERE id = $1
        UNION ALL
        SELECT m.id, m.parentId FROM ${this.#database.table('messages')} m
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
    await this.#database
      .query(
        `INSERT INTO ${this.#database.table('checkpoints')} (id, chatId, name, messageId, createdAt)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT(chatId, name) DO UPDATE SET
         messageId = EXCLUDED.messageId,
         createdAt = EXCLUDED.createdAt`,
        [
          checkpoint.id,
          checkpoint.chatId,
          checkpoint.name,
          checkpoint.messageId,
          checkpoint.createdAt,
        ],
      )
      .catch((error: unknown) =>
        rethrowMissingChat(error, 'checkpoints', checkpoint.chatId),
      );
  }

  async getCheckpoint(
    chatId: string,
    name: string,
  ): Promise<CheckpointData | undefined> {
    const [checkpoint] = await this.#database.rows(
      storedCheckpoint,
      `SELECT * FROM ${this.#database.table('checkpoints')} WHERE chatId = $1 AND name = $2`,
      [chatId, name],
    );
    return checkpoint;
  }

  async listCheckpoints(chatId: string): Promise<CheckpointInfo[]> {
    return this.#database.rows(
      checkpointInfo,
      `SELECT id, name, messageId, createdAt
       FROM ${this.#database.table('checkpoints')}
       WHERE chatId = $1
       ORDER BY createdAt DESC`,
      [chatId],
    );
  }

  async deleteCheckpoint(chatId: string, name: string): Promise<void> {
    await this.#database.query(
      `DELETE FROM ${this.#database.table('checkpoints')} WHERE chatId = $1 AND name = $2`,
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

    let sql = `
      SELECT
        m.id,
        m.chatId,
        m.parentId,
        m.name,
        m.type,
        m.data,
        m.createdAt,
        ts_rank(fts.content_vector, plainto_tsquery('english', $2)) as rank,
        ts_headline('english', fts.content, plainto_tsquery('english', $2),
          'StartSel=<mark>, StopSel=</mark>, MaxWords=32, MinWords=5, MaxFragments=1') as snippet
      FROM ${this.#database.table('messages_fts')} fts
      JOIN ${this.#database.table('messages')} m ON m.id = fts.messageId
      WHERE fts.content_vector @@ plainto_tsquery('english', $2)
        AND fts.chatId = $1
    `;

    const params: PostgresParameter[] = [chatId, query];
    let paramIndex = 3;

    if (roles && roles.length > 0) {
      const placeholders = roles.map(() => `$${paramIndex++}`).join(', ');
      sql += ` AND fts.name IN (${placeholders})`;
      params.push(...roles);
    }

    sql += ` ORDER BY rank DESC LIMIT $${paramIndex}`;
    params.push(limit);

    return this.#database.rows(searchResult, sql, params);
  }

  // ==========================================================================
  // Visualization Operations
  // ==========================================================================

  async getGraph(chatId: string): Promise<GraphData> {
    const messageRows = await this.#database.rows(
      graphMessageRow,
      `SELECT id, parentId, name, data, createdAt
       FROM ${this.#database.table('messages')}
       WHERE chatId = $1
       ORDER BY createdAt ASC`,
      [chatId],
    );

    const nodes: GraphNode[] = messageRows.map((row) => {
      const data = row.data;
      const content = typeof data === 'string' ? data : JSON.stringify(data);
      return {
        id: row.id,
        parentId: row.parentid,
        role: row.name,
        content: content.length > 50 ? content.slice(0, 50) + '...' : content,
        createdAt: row.createdat,
      };
    });

    const branches = await this.#database.rows(
      graphBranch,
      `SELECT name, headMessageId, isActive
       FROM ${this.#database.table('branches')}
       WHERE chatId = $1
       ORDER BY createdAt ASC`,
      [chatId],
    );

    const checkpoints = await this.#database.rows(
      graphCheckpoint,
      `SELECT name, messageId
       FROM ${this.#database.table('checkpoints')}
       WHERE chatId = $1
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
