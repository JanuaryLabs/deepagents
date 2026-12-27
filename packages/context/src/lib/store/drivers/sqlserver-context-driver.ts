import type { SqlServerDatabase } from '@zukhruf/database/sqlserver';
import {
  SqlServerForeignKeyConstraintViolationError,
  type SqlServerParameter,
  type SqlServerParameters,
  type SqlServerQueryable,
  type SqlServerRow,
  quoteIdentifier,
} from '@zukhruf/sql/sqlserver';
import { z } from 'zod';

import { bigintColumn, parseJson, parseJsonObject } from '../columns.ts';
import { declaration } from '../ddl.sqlserver.ts';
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

// Row shapes as @zukhruf/sql (mssql over tedious) returns them for ddl.sqlserver.ts: BIGINT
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

const branchInfo = z.object({
  id: z.string(),
  name: z.string(),
  headMessageId: z.string().nullable(),
  isActive: z.boolean(),
  messageCount: z.number(),
  createdAt: bigintColumn,
}) satisfies z.ZodType<BranchInfo>;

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

const hasChildrenRow = z.object({ hasChildren: z.number() });

const graphMessage = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  name: z.string(),
  data: z.string().transform(parseJson),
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

/** The SQL of the context store on SQL Server. */
export class SqlServerContextDriver implements ContextDriver {
  readonly #database: SqlServerDatabase;
  readonly #chats: string;
  readonly #messages: string;
  readonly #branches: string;
  readonly #checkpoints: string;
  readonly #search: string;

  constructor(database: SqlServerDatabase) {
    const schema = quoteIdentifier(database.schema);
    this.#database = database;
    this.#chats = `${schema}.[chats]`;
    this.#messages = `${schema}.[messages]`;
    this.#branches = `${schema}.[branches]`;
    this.#checkpoints = `${schema}.[checkpoints]`;
    this.#search = `${schema}.[messages_fts]`;
  }

  provision(signal: Signal): Promise<void> {
    return this.#database.provision(declaration(this.#database.schema), {
      rows: 'keep',
      signal,
    });
  }

  async createChat(chat: ChatData, signal: Signal): Promise<StoredChatData> {
    return this.#transaction(signal, async (queryable) => {
      // createdAt and updatedAt are set by the DEFAULT of the columns
      const [row] = await queryable.query(
        `
        INSERT INTO ${this.#chats} (id, userId, title, metadata)
        OUTPUT INSERTED.*
        VALUES (@id, @userId, @title, @metadata)
      `,
        {
          id: chat.id,
          userId: chat.userId,
          title: chat.title ?? null,
          metadata: chat.metadata ? JSON.stringify(chat.metadata) : null,
        },
        { signal },
      );
      const created = storedChat.parse(row);

      await queryable.query(
        `
        INSERT INTO ${this.#branches} (id, chatId, name, headMessageId, isActive, createdAt)
        VALUES (@id, @chatId, 'main', NULL, 1, @createdAt)
      `,
        { id: crypto.randomUUID(), chatId: chat.id, createdAt: Date.now() },
        { signal },
      );

      return created;
    });
  }

  async upsertChat(chat: ChatData, signal: Signal): Promise<StoredChatData> {
    return this.#transaction(signal, async (queryable) => {
      // The no-op UPDATE makes OUTPUT give an existing row too, as the
      // ON CONFLICT of the other engines does.
      const [row] = await queryable.query(
        `
        MERGE ${this.#chats} AS target
        USING (SELECT @id AS id, @userId AS userId, @title AS title, @metadata AS metadata) AS source
        ON target.id = source.id
        WHEN MATCHED THEN
          UPDATE SET id = target.id
        WHEN NOT MATCHED THEN
          INSERT (id, userId, title, metadata, createdAt, updatedAt)
          VALUES (source.id, source.userId, source.title, source.metadata, @now, @now)
        OUTPUT INSERTED.*;
      `,
        {
          id: chat.id,
          userId: chat.userId,
          title: chat.title ?? null,
          metadata: chat.metadata ? JSON.stringify(chat.metadata) : null,
          now: Date.now(),
        },
        { signal },
      );
      const upserted = storedChat.parse(row);

      await queryable.query(
        `
        IF NOT EXISTS (SELECT 1 FROM ${this.#branches} WHERE chatId = @chatId AND name = 'main')
        BEGIN
          INSERT INTO ${this.#branches} (id, chatId, name, headMessageId, isActive, createdAt)
          VALUES (@id, @chatId, 'main', NULL, 1, @createdAt)
        END
      `,
        { id: crypto.randomUUID(), chatId: chat.id, createdAt: Date.now() },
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
      `SELECT * FROM ${this.#chats} WHERE id = @chatId`,
      { chatId },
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
        `
        SELECT *
        FROM ${this.#chats} WITH (UPDLOCK, HOLDLOCK)
        WHERE id = @chatId;
      `,
        { chatId },
        { signal },
      );
      const current = storedChat.optional().parse(row);
      if (!current) throw new ChatNotFoundError(chatId);

      const updates = update(current);
      if (updates === undefined) return current;

      const setClauses = [
        "updatedAt = DATEDIFF_BIG(ms, '1970-01-01', GETUTCDATE())",
      ];
      const parameters: Record<string, SqlServerParameter> = { chatId };
      if (updates.title !== undefined) {
        setClauses.push('title = @title');
        parameters.title = updates.title;
      }
      if (updates.metadata !== undefined) {
        setClauses.push('metadata = @metadata');
        parameters.metadata = JSON.stringify(updates.metadata);
      }

      const [updated] = await queryable.query(
        `
        UPDATE ${this.#chats}
        SET ${setClauses.join(', ')}
        OUTPUT INSERTED.*
        WHERE id = @chatId;
      `,
        parameters,
        { signal },
      );
      return storedChat.parse(updated);
    });
  }

  async listChats(
    options: ListChatsOptions,
    signal: Signal,
  ): Promise<ChatInfo[]> {
    const parameters: Record<string, SqlServerParameter> = {};
    const whereClauses: string[] = [];

    if (options.userId !== undefined && options.userId !== '') {
      whereClauses.push('c.userId = @userId');
      parameters.userId = options.userId;
    }

    if (options.metadata) {
      const { key, value } = options.metadata;
      // The bytes are compared: the collation of the database ignores case.
      whereClauses.push(`EXISTS (
        SELECT 1 FROM OPENJSON(c.metadata) AS field
        INNER JOIN OPENJSON(@metadata) AS wanted
          ON field.[key] = wanted.[key]
          AND field.[type] = wanted.[type]
          AND CONVERT(VARBINARY(MAX), field.[value]) = CONVERT(VARBINARY(MAX), wanted.[value])
      )`);
      parameters.metadata = JSON.stringify({ [key]: value });
    }

    const whereClause =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    let paginationClause = '';
    if (options.limit !== undefined) {
      paginationClause = ' OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY';
      parameters.offset = options.offset ?? 0;
      parameters.limit = options.limit;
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
      GROUP BY c.id, c.userId, c.title, c.metadata, c.createdAt, c.updatedAt
      ORDER BY c.updatedAt DESC${paginationClause}`,
      parameters,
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
            `DELETE FROM ${this.#chats} OUTPUT DELETED.id WHERE id = @chatId`,
            { chatId },
            signal,
          )
        : await this.#query(
            `DELETE FROM ${this.#chats} OUTPUT DELETED.id WHERE id = @chatId AND userId = @userId`,
            { chatId, userId },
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
        await queryable.query(
          `
        MERGE ${this.#messages} AS target
        USING (SELECT @id AS id) AS source
        ON target.id = source.id
        WHEN MATCHED THEN
          UPDATE SET name = @name, type = @type, data = @data
        WHEN NOT MATCHED THEN
          INSERT (id, chatId, parentId, name, type, data, createdAt)
          VALUES (@id, @chatId, @parentId, @name, @type, @data, @createdAt);
      `,
          {
            id: message.id,
            chatId: message.chatId,
            parentId: message.parentId,
            name: message.name,
            type: message.type ?? null,
            data: JSON.stringify(message.data),
            createdAt: message.createdAt,
          },
          { signal },
        );
        await this.#index(queryable, message, signal);
      }
    }).catch((error: unknown) =>
      this.#rethrowMissingChat(
        error,
        messages.map((message) => message.chatId),
        signal,
      ),
    );
  }

  async setMessageParent(
    messageId: string,
    parentId: string | null,
    signal: Signal,
  ): Promise<boolean> {
    const updated = await this.#query(
      `UPDATE ${this.#messages} SET parentId = @parentId
       OUTPUT INSERTED.id
       WHERE id = @messageId`,
      { parentId, messageId },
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
      `SELECT * FROM ${this.#messages} WHERE id = @messageId`,
      { messageId },
      signal,
    );
    return message;
  }

  async getMessageChain(
    headId: string,
    signal: Signal,
  ): Promise<MessageData[]> {
    // The default MAXRECURSION fails a chain of more than 100 messages.
    return this.#rows(
      storedMessage,
      `WITH chain AS (
        SELECT *, 0 as depth FROM ${this.#messages} WHERE id = @headId
        UNION ALL
        SELECT m.*, c.depth + 1 FROM ${this.#messages} m
        INNER JOIN chain c ON m.id = c.parentId
        WHERE c.depth < ${MAX_CHAIN}
      )
      SELECT * FROM chain
      ORDER BY depth DESC
      OPTION (MAXRECURSION 0)`,
      { headId },
      signal,
    );
  }

  async hasChildren(messageId: string, signal: Signal): Promise<boolean> {
    const [row] = await this.#rows(
      hasChildrenRow,
      `SELECT CASE WHEN EXISTS(SELECT 1 FROM ${this.#messages} WHERE parentId = @messageId) THEN 1 ELSE 0 END as hasChildren`,
      { messageId },
      signal,
    );
    return row.hasChildren === 1;
  }

  async createBranch(branch: BranchData, signal: Signal): Promise<void> {
    await this.#query(
      `INSERT INTO ${this.#branches} (id, chatId, name, headMessageId, isActive, createdAt)
       VALUES (@id, @chatId, @name, @headMessageId, @isActive, @createdAt)`,
      {
        id: branch.id,
        chatId: branch.chatId,
        name: branch.name,
        headMessageId: branch.headMessageId,
        isActive: branch.isActive,
        createdAt: branch.createdAt,
      },
      signal,
    ).catch((error: unknown) =>
      this.#rethrowMissingChat(error, [branch.chatId], signal),
    );
  }

  async getBranch(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<BranchData | undefined> {
    const [branch] = await this.#rows(
      storedBranch,
      `SELECT * FROM ${this.#branches} WHERE chatId = @chatId AND name = @name`,
      { chatId, name },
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
      `SELECT * FROM ${this.#branches} WHERE chatId = @chatId AND isActive = 1`,
      { chatId },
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
        `UPDATE ${this.#branches} SET isActive = 0 WHERE chatId = @chatId`,
        { chatId },
        { signal },
      );
      await queryable.query(
        `UPDATE ${this.#branches} SET isActive = 1 WHERE id = @branchId`,
        { branchId },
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
      `UPDATE ${this.#branches} SET headMessageId = @messageId
       OUTPUT INSERTED.id
       WHERE id = @branchId
         AND (headMessageId = @expected OR (headMessageId IS NULL AND @expected IS NULL))`,
      { messageId, branchId, expected: expectedHeadMessageId },
      signal,
    );
    return updated.length > 0;
  }

  async listBranches(chatId: string, signal: Signal): Promise<BranchInfo[]> {
    return this.#rows(
      branchInfo,
      `WITH chain AS (
        SELECT b.id AS branchId, m.id, m.parentId, 0 AS depth
        FROM ${this.#branches} b INNER JOIN ${this.#messages} m ON m.id = b.headMessageId
        WHERE b.chatId = @chatId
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
      WHERE b.chatId = @chatId
      ORDER BY b.createdAt ASC
      OPTION (MAXRECURSION 0)`,
      { chatId },
      signal,
    );
  }

  async createCheckpoint(
    checkpoint: CheckpointData,
    signal: Signal,
  ): Promise<void> {
    await this.#query(
      `
        MERGE ${this.#checkpoints} AS target
        USING (SELECT @chatId AS chatId, @name AS name) AS source
        ON target.chatId = source.chatId AND target.name = source.name
        WHEN MATCHED THEN
          UPDATE SET messageId = @messageId, createdAt = @createdAt
        WHEN NOT MATCHED THEN
          INSERT (id, chatId, name, messageId, createdAt)
          VALUES (@id, @chatId, @name, @messageId, @createdAt);
      `,
      {
        id: checkpoint.id,
        chatId: checkpoint.chatId,
        name: checkpoint.name,
        messageId: checkpoint.messageId,
        createdAt: checkpoint.createdAt,
      },
      signal,
    ).catch((error: unknown) =>
      this.#rethrowMissingChat(error, [checkpoint.chatId], signal),
    );
  }

  async getCheckpoint(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<CheckpointData | undefined> {
    const [checkpoint] = await this.#rows(
      storedCheckpoint,
      `SELECT * FROM ${this.#checkpoints} WHERE chatId = @chatId AND name = @name`,
      { chatId, name },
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
       WHERE chatId = @chatId
       ORDER BY createdAt DESC`,
      { chatId },
      signal,
    );
  }

  async deleteCheckpoint(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<void> {
    await this.#query(
      `DELETE FROM ${this.#checkpoints} WHERE chatId = @chatId AND name = @name`,
      { chatId, name },
      signal,
    );
  }

  async searchMessages(
    chatId: string,
    { query, roles, limit }: Search,
    signal: Signal,
  ): Promise<SearchResult[]> {
    // Full-Text Search has no ts_headline, so the snippet is the start of the text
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
        FROM ${this.#search} fts
        INNER JOIN CONTAINSTABLE(${this.#search}, content, @query) ct
          ON fts.messageId = ct.[KEY]
        INNER JOIN ${this.#messages} m ON m.id = fts.messageId
        WHERE fts.chatId = @chatId
      `;
    const parameters: Record<string, SqlServerParameter> = {
      query,
      chatId,
      limit,
    };

    if (roles.length > 0) {
      sql += ` AND fts.name IN (${roles.map((_role, index) => `@role${index}`).join(', ')})`;
      for (const [index, role] of roles.entries())
        parameters[`role${index}`] = role;
    }

    sql += ' ORDER BY ct.RANK DESC OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY';

    return this.#rows(searchResult, sql, parameters, signal);
  }

  async getGraph(chatId: string, signal: Signal): Promise<StoredGraph> {
    return {
      messages: await this.#rows(
        graphMessage,
        `SELECT id, parentId, name, data, createdAt
       FROM ${this.#messages}
       WHERE chatId = @chatId
       ORDER BY createdAt ASC`,
        { chatId },
        signal,
      ),
      branches: await this.#rows(
        graphBranch,
        `SELECT name, headMessageId, isActive
       FROM ${this.#branches}
       WHERE chatId = @chatId
       ORDER BY createdAt ASC`,
        { chatId },
        signal,
      ),
      checkpoints: await this.#rows(
        graphCheckpoint,
        `SELECT name, messageId
       FROM ${this.#checkpoints}
       WHERE chatId = @chatId
       ORDER BY createdAt ASC`,
        { chatId },
        signal,
      ),
    };
  }

  async #index(
    queryable: SqlServerQueryable,
    message: MessageData,
    signal: Signal,
  ): Promise<void> {
    await queryable.query(
      `
        MERGE ${this.#search} AS target
        USING (SELECT @messageId AS messageId) AS source
        ON target.messageId = source.messageId
        WHEN MATCHED THEN
          UPDATE SET chatId = @chatId, name = @name, content = @content
        WHEN NOT MATCHED THEN
          INSERT (messageId, chatId, name, content)
          VALUES (@messageId, @chatId, @name, @content);
      `,
      {
        messageId: message.id,
        chatId: message.chatId,
        name: message.name,
        content: indexedText(message.data),
      },
      { signal },
    );
  }

  async #rethrowMissingChat(
    error: unknown,
    chatIds: readonly string[],
    signal: Signal,
  ): Promise<never> {
    if (error instanceof SqlServerForeignKeyConstraintViolationError) {
      for (const chatId of new Set(chatIds)) {
        if (!(await this.getChat(chatId, signal)))
          throw new ChatNotFoundError(chatId, { cause: error });
      }
    }
    throw error;
  }

  async #transaction<T>(
    signal: Signal,
    work: (queryable: SqlServerQueryable) => Promise<T>,
  ): Promise<T> {
    return this.#database.transaction(({ queryable }) => work(queryable), {
      signal,
    });
  }

  async #query(
    sql: string,
    parameters: SqlServerParameters,
    signal: Signal,
  ): Promise<readonly SqlServerRow[]> {
    return this.#database.queryable.query(sql, parameters, { signal });
  }

  async #rows<Row extends z.ZodType>(
    row: Row,
    sql: string,
    parameters: SqlServerParameters,
    signal: Signal,
  ): Promise<z.output<Row>[]> {
    return z.array(row).parse(await this.#query(sql, parameters, signal));
  }
}
