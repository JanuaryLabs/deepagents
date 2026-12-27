import { isRecord } from '@ai-sdk/provider-utils';
import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';

import type { ContextDriver, Signal } from './drivers/context-driver.ts';
import { PostgresContextDriver } from './drivers/postgres-context-driver.ts';
import { SqliteContextDriver } from './drivers/sqlite-context-driver.ts';
import { SqlServerContextDriver } from './drivers/sqlserver-context-driver.ts';
import type { Engine, Engines } from './engines.ts';
import {
  type BranchData,
  type BranchInfo,
  type ChatData,
  type ChatInfo,
  ChatNotFoundError,
  type ChatUpdater,
  type CheckpointData,
  type CheckpointInfo,
  type DeleteChatOptions,
  type GraphData,
  type ListChatsOptions,
  type MessageData,
  type SearchOptions,
  type SearchResult,
  type StoredChatData,
} from './store.ts';

/** What each call of a store takes beside its own arguments. */
export interface StoreCall {
  readonly signal?: AbortSignal;
}

const drivers: {
  readonly [E in Engine]: (database: Engines[E]) => ContextDriver;
} = {
  sqlite: (database) => new SqliteContextDriver(database),
  postgres: (database) => new PostgresContextDriver(database, database.schema),
  sqlserver: (database) => new SqlServerContextDriver(database),
};

function refuseOwnParent(messageId: string, parentId: string | null): void {
  if (parentId === messageId) {
    throw new Error(`Message ${messageId} cannot be its own parent`);
  }
}

/** The text of a stored message, or its JSON when it holds no message parts. */
function graphContent(data: unknown): string {
  if (typeof data === 'string') return data;
  if (!isRecord(data) || !Array.isArray(data.parts))
    return JSON.stringify(data);
  return data.parts
    .flatMap((part: unknown) => {
      if (!isRecord(part) || part.type !== 'text') return [];
      return [typeof part.text === 'string' ? part.text : ''];
    })
    .join(' ');
}

/**
 * The chats of agents in SQLite, Postgres or SQL Server: the message graph of
 * each chat, its branches and its checkpoints.
 * - Branching: a rewind creates a new branch, and the original stays intact.
 * - Checkpoints: pointers to specific messages for easy restore.
 *
 * The host builds the database and closes its connection. Before its first
 * statement the store makes its tables in it and keeps their rows, or only
 * checks them (`SchemaDriftError`) when the database was built with
 * `migrate: false`. On SQLite each verb but `getMessages` has run its SQL when
 * its call returns, so a host can call it inside a transaction of the
 * connection. Before a raw `BEGIN`, call `provision()`: the store does not
 * see a `ROLLBACK` undo its tables, and does not make them again.
 * `database.transaction` needs no such call. A raw transaction that writes
 * starts with `BEGIN IMMEDIATE`: `updateChat` and `deleteChat` read before they
 * write, so as the first verb of a deferred `BEGIN` they do not wait for
 * another writer, but fail at once with `database is locked`.
 */
export class ContextStore<E extends Engine = Engine> {
  /** The engine of its database: `bind` is there on 'postgres' alone. */
  readonly engine: E;
  readonly #database: Engines[E] & { readonly engine: E };
  #driver: ContextDriver;

  /** Runs no query. */
  constructor(database: Engines[E] & { readonly engine: E }) {
    this.engine = database.engine;
    this.#database = database;
    this.#driver = drivers[database.engine](database);
  }

  /**
   * Makes the tables fit now. The store does it itself before its first
   * statement, but a bound store never does: call it before the transaction.
   */
  async provision(options?: StoreCall): Promise<void> {
    await this.#driver.provision(options?.signal);
  }

  /**
   * The store as `transaction` sees it: each verb commits or rolls back with
   * it. A bound store names its tables in its own schema and runs in the
   * transaction. There a failed statement ends the whole transaction.
   */
  bind(
    this: ContextStore<'postgres'>,
    transaction: PostgresDatabaseTransaction,
  ): ContextStore<'postgres'> {
    const bound = new ContextStore(this.#database);
    bound.#driver = new PostgresContextDriver(
      transaction,
      this.#database.schema,
    );
    return bound;
  }

  /** No `await` stands before the verb when the provision gives undefined. */
  async #run<T>(
    options: StoreCall | undefined,
    verb: (driver: ContextDriver, signal: Signal) => Promise<T>,
  ): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const provisioned = this.#driver.provision(signal);
    if (provisioned !== undefined) await provisioned;
    return verb(this.#driver, signal);
  }

  // ==========================================================================
  // Chat Operations
  // ==========================================================================

  /**
   * Create a new chat.
   * @returns the stored chat data with timestamps.
   */
  async createChat(
    chat: ChatData,
    options?: StoreCall,
  ): Promise<StoredChatData> {
    return this.#run(options, (driver, signal) =>
      driver.createChat(chat, signal),
    );
  }

  /**
   * Create a chat if it doesn't exist, or return existing one.
   * Returns the stored chat data with timestamps.
   */
  async upsertChat(
    chat: ChatData,
    options?: StoreCall,
  ): Promise<StoredChatData> {
    return this.#run(options, (driver, signal) =>
      driver.upsertChat(chat, signal),
    );
  }

  /**
   * Get a chat by ID.
   */
  async getChat(
    chatId: string,
    options?: StoreCall,
  ): Promise<StoredChatData | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getChat(chatId, signal),
    );
  }

  /**
   * Atomically read and update a chat while holding the store's write lock.
   * Return `undefined` from the updater to leave the chat unchanged.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  async updateChat(
    chatId: string,
    update: ChatUpdater,
    options?: StoreCall,
  ): Promise<StoredChatData> {
    return this.#run(options, (driver, signal) =>
      driver.updateChat(chatId, update, signal),
    );
  }

  /**
   * List chats, sorted by updatedAt descending.
   * @param options - Optional filters for userId, metadata, limit, offset
   */
  async listChats(options?: ListChatsOptions & StoreCall): Promise<ChatInfo[]> {
    return this.#run(options, (driver, signal) =>
      driver.listChats(options ?? {}, signal),
    );
  }

  /**
   * Delete a chat and all associated data (messages, branches, checkpoints).
   * Returns true if deleted, false if not found or userId mismatch.
   */
  async deleteChat(
    chatId: string,
    options?: DeleteChatOptions & StoreCall,
  ): Promise<boolean> {
    return this.#run(options, (driver, signal) =>
      driver.deleteChat(chatId, options?.userId, signal),
    );
  }

  // ==========================================================================
  // Message Operations (Graph Nodes)
  // ==========================================================================

  /**
   * Add a message to the graph.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  async addMessage(message: MessageData, options?: StoreCall): Promise<void> {
    return this.addMessages([message], options);
  }

  /**
   * Add multiple messages to the graph: all of them, or none.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  async addMessages(
    messages: MessageData[],
    options?: StoreCall,
  ): Promise<void> {
    if (messages.length === 0) return;
    for (const { id, parentId } of messages) refuseOwnParent(id, parentId);
    return this.#run(options, (driver, signal) =>
      driver.addMessages(messages, signal),
    );
  }

  /**
   * Get a message by ID.
   */
  async getMessage(
    messageId: string,
    options?: StoreCall,
  ): Promise<MessageData | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getMessage(messageId, signal),
    );
  }

  /**
   * Walk up the parent chain from a head message, returning messages in
   * chronological order (root first). A chain that loops on itself ends after
   * 100,000 steps.
   */
  async getMessageChain(
    headId: string,
    options?: StoreCall,
  ): Promise<MessageData[]> {
    return this.#run(options, (driver, signal) =>
      driver.getMessageChain(headId, signal),
    );
  }

  /**
   * Get all messages for a chat from the active branch.
   * Returns messages in chronological order (oldest first).
   *
   * @throws ChatNotFoundError if chat doesn't exist
   * @returns Empty array if chat has no active branch or branch has no messages
   */
  async getMessages(
    chatId: string,
    options?: StoreCall,
  ): Promise<MessageData[]> {
    if ((await this.getChat(chatId, options)) === undefined) {
      throw new ChatNotFoundError(chatId);
    }
    const headId =
      (await this.getActiveBranch(chatId, options))?.headMessageId ?? '';
    return headId === '' ? [] : this.getMessageChain(headId, options);
  }

  /**
   * Check if a message has children (is a fork point).
   */
  async hasChildren(messageId: string, options?: StoreCall): Promise<boolean> {
    return this.#run(options, (driver, signal) =>
      driver.hasChildren(messageId, signal),
    );
  }

  /**
   * Re-parent a message onto a new parent. Used by the save pipeline to graft
   * a turn that lost a head race onto the winning head — message upserts
   * deliberately never touch `parentId`, so this is the only mutation path.
   *
   * @throws Error if the message doesn't exist
   */
  async setMessageParent(
    messageId: string,
    parentId: string | null,
    options?: StoreCall,
  ): Promise<void> {
    refuseOwnParent(messageId, parentId);
    const found = await this.#run(options, (driver, signal) =>
      driver.setMessageParent(messageId, parentId, signal),
    );
    if (!found) throw new Error(`Message ${messageId} not found`);
  }

  // ==========================================================================
  // Branch Operations
  // ==========================================================================

  /**
   * Create a new branch.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  async createBranch(branch: BranchData, options?: StoreCall): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.createBranch(branch, signal),
    );
  }

  /**
   * Get a branch by chat ID and name.
   */
  async getBranch(
    chatId: string,
    name: string,
    options?: StoreCall,
  ): Promise<BranchData | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getBranch(chatId, name, signal),
    );
  }

  /**
   * Get the active branch for a chat.
   */
  async getActiveBranch(
    chatId: string,
    options?: StoreCall,
  ): Promise<BranchData | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getActiveBranch(chatId, signal),
    );
  }

  /**
   * Set a branch as active (and deactivate others).
   */
  async setActiveBranch(
    chatId: string,
    branchId: string,
    options?: StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.setActiveBranch(chatId, branchId, signal),
    );
  }

  /**
   * Atomically advance a branch's head message, but only if the branch's
   * current head still equals `expectedHeadMessageId` (compare-and-swap).
   *
   * Concurrent writers each commit through this CAS so a stale writer can
   * never rewind the head and silently orphan another writer's turn. Callers
   * that lose the race re-read the branch and reconcile (see SavePipeline).
   *
   * @returns true if the head was updated, false if the expectation failed
   */
  async updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
    options?: StoreCall,
  ): Promise<boolean> {
    return this.#run(options, (driver, signal) =>
      driver.updateBranchHead(
        branchId,
        messageId,
        expectedHeadMessageId,
        signal,
      ),
    );
  }

  /**
   * List all branches for a chat.
   */
  async listBranches(
    chatId: string,
    options?: StoreCall,
  ): Promise<BranchInfo[]> {
    return this.#run(options, (driver, signal) =>
      driver.listBranches(chatId, signal),
    );
  }

  // ==========================================================================
  // Checkpoint Operations
  // ==========================================================================

  /**
   * Create a checkpoint.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  async createCheckpoint(
    checkpoint: CheckpointData,
    options?: StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.createCheckpoint(checkpoint, signal),
    );
  }

  /**
   * Get a checkpoint by chat ID and name.
   */
  async getCheckpoint(
    chatId: string,
    name: string,
    options?: StoreCall,
  ): Promise<CheckpointData | undefined> {
    return this.#run(options, (driver, signal) =>
      driver.getCheckpoint(chatId, name, signal),
    );
  }

  /**
   * List all checkpoints for a chat.
   */
  async listCheckpoints(
    chatId: string,
    options?: StoreCall,
  ): Promise<CheckpointInfo[]> {
    return this.#run(options, (driver, signal) =>
      driver.listCheckpoints(chatId, signal),
    );
  }

  /**
   * Delete a checkpoint.
   */
  async deleteCheckpoint(
    chatId: string,
    name: string,
    options?: StoreCall,
  ): Promise<void> {
    return this.#run(options, (driver, signal) =>
      driver.deleteCheckpoint(chatId, name, signal),
    );
  }

  // ==========================================================================
  // Search Operations
  // ==========================================================================

  /**
   * Search messages using the full-text search of the engine.
   *
   * @param chatId - The chat to search in
   * @param query - The query, in the syntax of the engine's full-text search:
   *   FTS5 on SQLite (AND, OR, NOT, phrases, prefix*), plain words on Postgres,
   *   a CONTAINS condition on SQL Server
   * @param options - Search options
   * @returns Search results, the most relevant first
   */
  async searchMessages(
    chatId: string,
    query: string,
    options?: SearchOptions & StoreCall,
  ): Promise<SearchResult[]> {
    const { roles = [], limit = 20 } = options ?? {};
    return this.#run(options, (driver, signal) =>
      driver.searchMessages(chatId, { query, roles, limit }, signal),
    );
  }

  // ==========================================================================
  // Visualization Operations
  // ==========================================================================

  /**
   * Get the complete graph data for a chat.
   * Returns all messages, branches, and checkpoints.
   */
  async getGraph(chatId: string, options?: StoreCall): Promise<GraphData> {
    const { messages, branches, checkpoints } = await this.#run(
      options,
      (driver, signal) => driver.getGraph(chatId, signal),
    );
    return {
      chatId,
      nodes: messages.map(({ id, parentId, name, data, createdAt }) => {
        const content = graphContent(data);
        return {
          id,
          parentId,
          role: name,
          content: content.length > 50 ? content.slice(0, 50) + '...' : content,
          createdAt,
        };
      }),
      branches,
      checkpoints,
    };
  }
}
