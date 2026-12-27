import {
  PostgresForeignKeyConstraintViolationError,
  type PostgresParameter,
  type PostgresQueryable,
  type PostgresRow,
  quoteIdentifier,
} from '@zukhruf/sql/postgres';
import { z } from 'zod';

import { bigintColumn, jsonObject } from '../columns.ts';
import { declaration } from '../ddl.postgres.ts';
import {
  type PostgresPlace,
  inTransaction,
  usable,
} from '../postgres-guard.ts';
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

const branchInfo = z
  .object({
    id: z.string(),
    name: z.string(),
    headmessageid: z.string().nullable(),
    isactive: z.boolean(),
    messagecount: bigintColumn,
    createdat: bigintColumn,
  })
  .transform((row): BranchInfo => ({
    id: row.id,
    name: row.name,
    headMessageId: row.headmessageid,
    isActive: row.isactive,
    messageCount: row.messagecount,
    createdAt: row.createdat,
  }));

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

const existsRow = z.object({ exists: z.boolean() });

const graphMessage = z
  .object({
    id: z.string(),
    parentid: z.string().nullable(),
    name: z.string(),
    data: z.unknown(),
    createdat: bigintColumn,
  })
  .transform((row) => ({
    id: row.id,
    parentId: row.parentid,
    name: row.name,
    data: row.data,
    createdAt: row.createdat,
  }));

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

/**
 * The SQL of the context store on Postgres, on the host's database or inside
 * one open transaction of it. A missing chat is read from the constraint that
 * refused the statement, never by a second query: inside a transaction the
 * failure has ended it.
 */
export class PostgresContextDriver implements ContextDriver {
  readonly #at: PostgresPlace;
  readonly #schema: string;
  readonly #chats: string;
  readonly #messages: string;
  readonly #branches: string;
  readonly #checkpoints: string;
  readonly #search: string;

  constructor(at: PostgresPlace, schema: string) {
    const quoted = quoteIdentifier(schema);
    this.#at = at;
    this.#schema = schema;
    this.#chats = `${quoted}."chats"`;
    this.#messages = `${quoted}."messages"`;
    this.#branches = `${quoted}."branches"`;
    this.#checkpoints = `${quoted}."checkpoints"`;
    this.#search = `${quoted}."messages_fts"`;
  }

  provision(signal: Signal): Promise<void> | undefined {
    // Whoever opened the transaction provisioned: a provision inside it waits
    // for a second connection of the pool.
    if (!('provision' in this.#at)) return undefined;
    return this.#at.provision(declaration(this.#schema), {
      rows: 'keep',
      signal,
    });
  }

  async createChat(chat: ChatData, signal: Signal): Promise<StoredChatData> {
    return this.#transaction(signal, async (queryable) => {
      const [row] = await queryable.query(
        `INSERT INTO ${this.#chats} (id, userId, title, metadata)
         VALUES ($1, $2, $3, $4)
         RETURNING *`,
        [
          chat.id,
          chat.userId,
          chat.title ?? null,
          chat.metadata ? JSON.stringify(chat.metadata) : null,
        ],
        { signal },
      );
      const created = storedChat.parse(row);

      await queryable.query(
        `INSERT INTO ${this.#branches} (id, chatId, name, headMessageId, isActive, createdAt)
         VALUES ($1, $2, 'main', NULL, TRUE, $3)`,
        [crypto.randomUUID(), chat.id, Date.now()],
        { signal },
      );

      return created;
    });
  }

  async upsertChat(chat: ChatData, signal: Signal): Promise<StoredChatData> {
    return this.#transaction(signal, async (queryable) => {
      const [row] = await queryable.query(
        `INSERT INTO ${this.#chats} (id, userId, title, metadata)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(id) DO UPDATE SET id = EXCLUDED.id
         RETURNING *`,
        [
          chat.id,
          chat.userId,
          chat.title ?? null,
          chat.metadata ? JSON.stringify(chat.metadata) : null,
        ],
        { signal },
      );
      const upserted = storedChat.parse(row);

      await queryable.query(
        `INSERT INTO ${this.#branches} (id, chatId, name, headMessageId, isActive, createdAt)
         VALUES ($1, $2, 'main', NULL, TRUE, $3)
         ON CONFLICT(chatId, name) DO NOTHING`,
        [crypto.randomUUID(), chat.id, Date.now()],
        { signal },
      );

      return upserted;
    });
  }

  async getChat(
    chatId: string,
    signal: Signal,
  ): Promise<StoredChatData | undefined> {
    const [chat] = await this.#rows(
      storedChat,
      `SELECT * FROM ${this.#chats} WHERE id = $1`,
      [chatId],
      signal,
    );
    return chat;
  }

  async updateChat(
    chatId: string,
    update: ChatUpdater,
    signal: Signal,
  ): Promise<StoredChatData> {
    return this.#transaction(signal, async (queryable) => {
      const [row] = await queryable.query(
        `SELECT * FROM ${this.#chats} WHERE id = $1 FOR UPDATE`,
        [chatId],
        { signal },
      );
      const current = storedChat.optional().parse(row);
      if (!current) throw new ChatNotFoundError(chatId);

      const updates = update(current);
      if (updates === undefined) return current;

      const setClauses = [
        'updatedAt = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT',
      ];
      const params: PostgresParameter[] = [];
      if (updates.title !== undefined) {
        params.push(updates.title);
        setClauses.push(`title = $${params.length}`);
      }
      if (updates.metadata !== undefined) {
        params.push(JSON.stringify(updates.metadata));
        setClauses.push(`metadata = $${params.length}`);
      }
      params.push(chatId);

      const [updated] = await queryable.query(
        `UPDATE ${this.#chats} SET ${setClauses.join(', ')} WHERE id = $${params.length} RETURNING *`,
        params,
        { signal },
      );
      return storedChat.parse(updated);
    });
  }

  async listChats(
    options: ListChatsOptions,
    signal: Signal,
  ): Promise<ChatInfo[]> {
    const params: PostgresParameter[] = [];
    const whereClauses: string[] = [];

    if (options.userId !== undefined && options.userId !== '') {
      params.push(options.userId);
      whereClauses.push(`c.userId = $${params.length}`);
    }

    if (options.metadata) {
      params.push(options.metadata.key, JSON.stringify(options.metadata.value));
      whereClauses.push(
        `c.metadata->$${params.length - 1} = $${params.length}::jsonb`,
      );
    }

    const whereClause =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    let limitClause = '';
    if (options.limit !== undefined) {
      params.push(options.limit);
      limitClause = ` LIMIT $${params.length}`;
      if (options.offset !== undefined) {
        params.push(options.offset);
        limitClause += ` OFFSET $${params.length}`;
      }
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
      FROM ${this.#chats} c
      LEFT JOIN ${this.#messages} m ON m.chatId = c.id
      LEFT JOIN ${this.#branches} b ON b.chatId = c.id
      ${whereClause}
      GROUP BY c.id
      ORDER BY c.updatedAt DESC${limitClause}`,
      params,
      signal,
    );
  }

  async deleteChat(
    chatId: string,
    userId: string | undefined,
    signal: Signal,
  ): Promise<boolean> {
    // CASCADE handles messages, branches, checkpoints, and messages_fts
    const deleted =
      userId === undefined
        ? await this.#query(
            `DELETE FROM ${this.#chats} WHERE id = $1 RETURNING id`,
            [chatId],
            signal,
          )
        : await this.#query(
            `DELETE FROM ${this.#chats} WHERE id = $1 AND userId = $2 RETURNING id`,
            [chatId, userId],
            signal,
          );
    return deleted.length > 0;
  }

  async addMessages(
    messages: readonly MessageData[],
    signal: Signal,
  ): Promise<void> {
    await this.#transaction(signal, async (queryable) => {
      for (const message of messages) {
        await queryable
          .query(
            `INSERT INTO ${this.#messages} (id, chatId, parentId, name, type, data, createdAt)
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
            { signal },
          )
          .catch((error: unknown) =>
            rethrowMissingChat(error, 'messages', message.chatId),
          );
        await this.#index(queryable, message, signal);
      }
    });
  }

  async setMessageParent(
    messageId: string,
    parentId: string | null,
    signal: Signal,
  ): Promise<boolean> {
    const updated = await this.#query(
      `UPDATE ${this.#messages} SET parentId = $1 WHERE id = $2 RETURNING id`,
      [parentId, messageId],
      signal,
    );
    return updated.length > 0;
  }

  async getMessage(
    messageId: string,
    signal: Signal,
  ): Promise<MessageData | undefined> {
    const [message] = await this.#rows(
      storedMessage,
      `SELECT * FROM ${this.#messages} WHERE id = $1`,
      [messageId],
      signal,
    );
    return message;
  }

  async getMessageChain(
    headId: string,
    signal: Signal,
  ): Promise<MessageData[]> {
    return this.#rows(
      storedMessage,
      `WITH RECURSIVE chain AS (
        SELECT *, 0 as depth FROM ${this.#messages} WHERE id = $1
        UNION ALL
        SELECT m.*, c.depth + 1 FROM ${this.#messages} m
        INNER JOIN chain c ON m.id = c.parentId
        WHERE c.depth < ${MAX_CHAIN}
      )
      SELECT * FROM chain
      ORDER BY depth DESC`,
      [headId],
      signal,
    );
  }

  async hasChildren(messageId: string, signal: Signal): Promise<boolean> {
    const [row] = await this.#rows(
      existsRow,
      `SELECT EXISTS(SELECT 1 FROM ${this.#messages} WHERE parentId = $1) as exists`,
      [messageId],
      signal,
    );
    return row.exists;
  }

  async createBranch(branch: BranchData, signal: Signal): Promise<void> {
    await this.#query(
      `INSERT INTO ${this.#branches} (id, chatId, name, headMessageId, isActive, createdAt)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        branch.id,
        branch.chatId,
        branch.name,
        branch.headMessageId,
        branch.isActive,
        branch.createdAt,
      ],
      signal,
    ).catch((error: unknown) =>
      rethrowMissingChat(error, 'branches', branch.chatId),
    );
  }

  async getBranch(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<BranchData | undefined> {
    const [branch] = await this.#rows(
      storedBranch,
      `SELECT * FROM ${this.#branches} WHERE chatId = $1 AND name = $2`,
      [chatId, name],
      signal,
    );
    return branch;
  }

  async getActiveBranch(
    chatId: string,
    signal: Signal,
  ): Promise<BranchData | undefined> {
    const [branch] = await this.#rows(
      storedBranch,
      `SELECT * FROM ${this.#branches} WHERE chatId = $1 AND isActive = TRUE`,
      [chatId],
      signal,
    );
    return branch;
  }

  async setActiveBranch(
    chatId: string,
    branchId: string,
    signal: Signal,
  ): Promise<void> {
    await this.#transaction(signal, async (queryable) => {
      await queryable.query(
        `UPDATE ${this.#branches} SET isActive = FALSE WHERE chatId = $1`,
        [chatId],
        { signal },
      );
      await queryable.query(
        `UPDATE ${this.#branches} SET isActive = TRUE WHERE id = $1`,
        [branchId],
        { signal },
      );
    });
  }

  async updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
    signal: Signal,
  ): Promise<boolean> {
    const updated = await this.#query(
      `UPDATE ${this.#branches} SET headMessageId = $1
       WHERE id = $2 AND headMessageId IS NOT DISTINCT FROM $3
       RETURNING id`,
      [messageId, branchId, expectedHeadMessageId],
      signal,
    );
    return updated.length > 0;
  }

  async listBranches(chatId: string, signal: Signal): Promise<BranchInfo[]> {
    return this.#rows(
      branchInfo,
      `WITH RECURSIVE chain AS (
        SELECT b.id AS branchId, m.id, m.parentId, 0 AS depth
        FROM ${this.#branches} b INNER JOIN ${this.#messages} m ON m.id = b.headMessageId
        WHERE b.chatId = $1
        UNION ALL
        SELECT c.branchId, m.id, m.parentId, c.depth + 1 FROM ${this.#messages} m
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
      FROM ${this.#branches} b
      LEFT JOIN (
        SELECT branchId, COUNT(*) AS messages FROM chain GROUP BY branchId
      ) counted ON counted.branchId = b.id
      WHERE b.chatId = $1
      ORDER BY b.createdAt ASC`,
      [chatId],
      signal,
    );
  }

  async createCheckpoint(
    checkpoint: CheckpointData,
    signal: Signal,
  ): Promise<void> {
    await this.#query(
      `INSERT INTO ${this.#checkpoints} (id, chatId, name, messageId, createdAt)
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
      signal,
    ).catch((error: unknown) =>
      rethrowMissingChat(error, 'checkpoints', checkpoint.chatId),
    );
  }

  async getCheckpoint(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<CheckpointData | undefined> {
    const [checkpoint] = await this.#rows(
      storedCheckpoint,
      `SELECT * FROM ${this.#checkpoints} WHERE chatId = $1 AND name = $2`,
      [chatId, name],
      signal,
    );
    return checkpoint;
  }

  async listCheckpoints(
    chatId: string,
    signal: Signal,
  ): Promise<CheckpointInfo[]> {
    return this.#rows(
      checkpointInfo,
      `SELECT id, name, messageId, createdAt
       FROM ${this.#checkpoints}
       WHERE chatId = $1
       ORDER BY createdAt DESC`,
      [chatId],
      signal,
    );
  }

  async deleteCheckpoint(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<void> {
    await this.#query(
      `DELETE FROM ${this.#checkpoints} WHERE chatId = $1 AND name = $2`,
      [chatId, name],
      signal,
    );
  }

  async searchMessages(
    chatId: string,
    { query, roles, limit }: Search,
    signal: Signal,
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
        ts_rank(fts.content_vector, plainto_tsquery('english', $2)) as rank,
        ts_headline('english', fts.content, plainto_tsquery('english', $2),
          'StartSel=<mark>, StopSel=</mark>, MaxWords=32, MinWords=5, MaxFragments=1') as snippet
      FROM ${this.#search} fts
      JOIN ${this.#messages} m ON m.id = fts.messageId
      WHERE fts.content_vector @@ plainto_tsquery('english', $2)
        AND fts.chatId = $1
    `;
    const params: PostgresParameter[] = [chatId, query];

    if (roles.length > 0) {
      const placeholders = roles.map(
        (_role, index) => `$${params.length + index + 1}`,
      );
      sql += ` AND fts.name IN (${placeholders.join(', ')})`;
      params.push(...roles);
    }

    params.push(limit);
    sql += ` ORDER BY rank DESC LIMIT $${params.length}`;

    return this.#rows(searchResult, sql, params, signal);
  }

  async getGraph(chatId: string, signal: Signal): Promise<StoredGraph> {
    return {
      messages: await this.#rows(
        graphMessage,
        `SELECT id, parentId, name, data, createdAt
       FROM ${this.#messages}
       WHERE chatId = $1
       ORDER BY createdAt ASC`,
        [chatId],
        signal,
      ),
      branches: await this.#rows(
        graphBranch,
        `SELECT name, headMessageId, isActive
       FROM ${this.#branches}
       WHERE chatId = $1
       ORDER BY createdAt ASC`,
        [chatId],
        signal,
      ),
      checkpoints: await this.#rows(
        graphCheckpoint,
        `SELECT name, messageId
       FROM ${this.#checkpoints}
       WHERE chatId = $1
       ORDER BY createdAt ASC`,
        [chatId],
        signal,
      ),
    };
  }

  async #index(
    queryable: PostgresQueryable,
    message: MessageData,
    signal: Signal,
  ): Promise<void> {
    await queryable.query(
      `INSERT INTO ${this.#search} (messageId, chatId, name, content)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT(messageId) DO UPDATE SET
           chatId = EXCLUDED.chatId,
           name = EXCLUDED.name,
           content = EXCLUDED.content`,
      [message.id, message.chatId, message.name, indexedText(message.data)],
      { signal },
    );
  }

  async #transaction<T>(
    signal: Signal,
    work: (queryable: PostgresQueryable) => Promise<T>,
  ): Promise<T> {
    return inTransaction(this.#at, ({ queryable }) => work(queryable), {
      signal,
    });
  }

  async #query(
    sql: string,
    params: readonly PostgresParameter[],
    signal: Signal,
  ): Promise<readonly PostgresRow[]> {
    return usable(this.#at).query(sql, params, { signal });
  }

  async #rows<Row extends z.ZodType>(
    row: Row,
    sql: string,
    params: readonly PostgresParameter[],
    signal: Signal,
  ): Promise<z.output<Row>[]> {
    return z.array(row).parse(await this.#query(sql, params, signal));
  }
}
