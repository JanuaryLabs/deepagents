/**
 * Graph-based context store types and abstract interface.
 *
 * The storage model uses a DAG (Directed Acyclic Graph) for messages:
 * - Messages are immutable nodes with parentId forming the graph
 * - Branches are pointers to head (tip) messages
 * - Checkpoints are pointers to specific messages
 * - History is preserved through branching (rewind creates new branch)
 */

// ============================================================================
// Chat Types
// ============================================================================

/**
 * Data for creating/storing a chat.
 */
export interface ChatData {
  id: string;
  userId: string;
  title?: string;
  metadata?: Record<string, unknown>;
}

/** Thrown by every store method that needs an existing chat when no chat has the given id. */
export class ChatNotFoundError extends Error {
  readonly code = 'DEEPAGENTS_CONTEXT_CHAT_NOT_FOUND';
  readonly chatId: string;

  constructor(chatId: string, options?: ErrorOptions) {
    super(`Chat "${chatId}" not found`, options);
    this.name = 'ChatNotFoundError';
    this.chatId = chatId;
  }
}

/**
 * Stored chat data returned from database (includes timestamps).
 */
export interface StoredChatData extends ChatData {
  createdAt: number;
  updatedAt: number;
}

export type ChatUpdate = Partial<Pick<ChatData, 'title' | 'metadata'>>;

export type ChatUpdater = (chat: StoredChatData) => ChatUpdate | undefined;

/**
 * Information about a chat for listing.
 */
export interface ChatInfo {
  id: string;
  userId: string;
  title?: string;
  metadata?: Record<string, unknown>;
  messageCount: number;
  branchCount: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Options for listing chats.
 */
export interface ListChatsOptions {
  /** Filter by user ID */
  userId?: string;
  /** Filter by metadata field (exact match on top-level primitive) */
  metadata?: { key: string; value: string | number | boolean };
  /** Maximum number of results to return */
  limit?: number;
  /** Number of results to skip (for pagination) */
  offset?: number;
}

/**
 * Options for deleting a chat.
 */
export interface DeleteChatOptions {
  /** If provided, only delete if chat belongs to this user */
  userId?: string;
}

// ============================================================================
// Message Types (Graph Nodes)
// ============================================================================

/**
 * Data for creating/storing a message (graph node).
 */
export interface MessageData {
  id: string;
  chatId: string;
  parentId: string | null; // null for root messages
  name: string; // 'user', 'assistant', 'role', 'hint', etc.
  type?: string; // 'message', 'fragment'
  data: unknown; // JSON-serializable content
  createdAt: number;
}

/**
 * Message with computed properties for listing.
 */
export interface MessageInfo extends MessageData {
  hasChildren: boolean;
}

// ============================================================================
// Branch Types
// ============================================================================

/**
 * Data for creating/storing a branch.
 * A branch is a pointer to a head message in the graph.
 */
export interface BranchData {
  id: string;
  chatId: string;
  name: string; // 'main', 'alt-1', etc.
  headMessageId: string | null; // null if branch is empty
  isActive: boolean;
  createdAt: number;
}

/**
 * Information about a branch for listing.
 */
export interface BranchInfo {
  id: string;
  name: string;
  headMessageId: string | null;
  isActive: boolean;
  messageCount: number; // count of messages in this branch's chain
  createdAt: number;
}

// ============================================================================
// Checkpoint Types
// ============================================================================

/**
 * Data for creating/storing a checkpoint.
 * A checkpoint is a pointer to a specific message in the graph.
 */
export interface CheckpointData {
  id: string;
  chatId: string;
  name: string;
  messageId: string;
  createdAt: number;
}

/**
 * Information about a checkpoint for listing.
 */
export interface CheckpointInfo {
  id: string;
  name: string;
  messageId: string;
  createdAt: number;
}

// ============================================================================
// Search Types
// ============================================================================

/**
 * Options for searching messages.
 */
export interface SearchOptions {
  /** Only search in specific roles (e.g., ['user', 'assistant']) */
  roles?: string[];
  /** Maximum results to return (default: 20) */
  limit?: number;
}

/**
 * Search result with relevance ranking.
 */
export interface SearchResult {
  /** The matched message */
  message: MessageData;
  /** BM25 relevance score (lower = more relevant) */
  rank: number;
  /** Highlighted snippet with matched terms */
  snippet?: string;
}

// ============================================================================
// Graph Visualization Types
// ============================================================================

/**
 * A node in the visualization graph.
 */
export interface GraphNode {
  id: string;
  parentId: string | null;
  role: string; // 'user', 'assistant', etc.
  content: string; // Truncated preview of message content
  createdAt: number;
}

/**
 * A branch pointer for visualization.
 */
export interface GraphBranch {
  name: string;
  headMessageId: string | null;
  isActive: boolean;
}

/**
 * A checkpoint pointer for visualization.
 */
export interface GraphCheckpoint {
  name: string;
  messageId: string;
}

/**
 * Complete graph data for visualization.
 */
export interface GraphData {
  chatId: string;
  nodes: GraphNode[];
  branches: GraphBranch[];
  checkpoints: GraphCheckpoint[];
}

// ============================================================================
// Abstract Store Interface
// ============================================================================

/**
 * Abstract base class for graph-based context storage.
 *
 * Implementations provide persistence for the message graph, branches,
 * and checkpoints. The graph model enables:
 * - Branching: rewind creates a new branch, original stays intact
 * - Checkpoints: pointers to specific messages for easy restore
 * - No data loss: soft delete only, all history preserved
 */
export abstract class ContextStore {
  // ==========================================================================
  // Chat Operations
  // ==========================================================================

  /**
   * Create a new chat.
   * @returns the stored chat data with timestamps.
   */
  abstract createChat(chat: ChatData): Promise<StoredChatData>;

  /**
   * Create a chat if it doesn't exist, or return existing one.
   * Returns the stored chat data with timestamps.
   */
  abstract upsertChat(chat: ChatData): Promise<StoredChatData>;

  /**
   * Get a chat by ID.
   */
  abstract getChat(chatId: string): Promise<StoredChatData | undefined>;

  /**
   * Atomically read and update a chat while holding the store's write lock.
   * Return `undefined` from the updater to leave the chat unchanged.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  abstract updateChat(
    chatId: string,
    update: ChatUpdater,
  ): Promise<StoredChatData>;

  /**
   * List chats, sorted by updatedAt descending.
   * @param options - Optional filters for userId, limit, offset
   */
  abstract listChats(options?: ListChatsOptions): Promise<ChatInfo[]>;

  /**
   * Delete a chat and all associated data (messages, branches, checkpoints).
   * Returns true if deleted, false if not found or userId mismatch.
   */
  abstract deleteChat(
    chatId: string,
    options?: DeleteChatOptions,
  ): Promise<boolean>;

  // ==========================================================================
  // Message Operations (Graph Nodes)
  // ==========================================================================

  /**
   * Add a message to the graph.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  abstract addMessage(message: MessageData): Promise<void>;

  /**
   * Add multiple messages to the graph.
   *
   * Stores can override this for atomic/batched persistence. The default keeps
   * the single-message contract for implementations that do not need a custom
   * batch path.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  async addMessages(messages: MessageData[]): Promise<void> {
    for (const message of messages) {
      await this.addMessage(message);
    }
  }

  /**
   * Get a message by ID.
   */
  abstract getMessage(messageId: string): Promise<MessageData | undefined>;

  /**
   * Walk up the parent chain from a head message, returning messages in
   * chronological order (root first).
   */
  abstract getMessageChain(headId: string): Promise<MessageData[]>;

  /**
   * Get all messages for a chat from the active branch.
   * Returns messages in chronological order (oldest first).
   *
   * @throws ChatNotFoundError if chat doesn't exist
   * @returns Empty array if chat has no active branch or branch has no messages
   */
  abstract getMessages(chatId: string): Promise<MessageData[]>;

  /**
   * Check if a message has children (is a fork point).
   */
  abstract hasChildren(messageId: string): Promise<boolean>;

  /**
   * Re-parent a message onto a new parent. Used by the save pipeline to graft
   * a turn that lost a head race onto the winning head — message upserts
   * deliberately never touch `parentId`, so this is the only mutation path.
   *
   * @throws Error if the message doesn't exist
   */
  abstract setMessageParent(
    messageId: string,
    parentId: string | null,
  ): Promise<void>;

  // ==========================================================================
  // Branch Operations
  // ==========================================================================

  /**
   * Create a new branch.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  abstract createBranch(branch: BranchData): Promise<void>;

  /**
   * Get a branch by chat ID and name.
   */
  abstract getBranch(
    chatId: string,
    name: string,
  ): Promise<BranchData | undefined>;

  /**
   * Get the active branch for a chat.
   */
  abstract getActiveBranch(chatId: string): Promise<BranchData | undefined>;

  /**
   * Set a branch as active (and deactivate others).
   */
  abstract setActiveBranch(chatId: string, branchId: string): Promise<void>;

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
  abstract updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
  ): Promise<boolean>;

  /**
   * List all branches for a chat.
   */
  abstract listBranches(chatId: string): Promise<BranchInfo[]>;

  // ==========================================================================
  // Checkpoint Operations
  // ==========================================================================

  /**
   * Create a checkpoint.
   *
   * @throws ChatNotFoundError if chat doesn't exist
   */
  abstract createCheckpoint(checkpoint: CheckpointData): Promise<void>;

  /**
   * Get a checkpoint by chat ID and name.
   */
  abstract getCheckpoint(
    chatId: string,
    name: string,
  ): Promise<CheckpointData | undefined>;

  /**
   * List all checkpoints for a chat.
   */
  abstract listCheckpoints(chatId: string): Promise<CheckpointInfo[]>;

  /**
   * Delete a checkpoint.
   */
  abstract deleteCheckpoint(chatId: string, name: string): Promise<void>;

  // ==========================================================================
  // Search Operations
  // ==========================================================================

  /**
   * Search messages using full-text search.
   *
   * @param chatId - The chat to search in
   * @param query - FTS5 query string (supports AND, OR, NOT, phrases, prefix*)
   * @param options - Search options
   * @returns Search results ordered by relevance (lower rank = more relevant)
   */
  abstract searchMessages(
    chatId: string,
    query: string,
    options?: SearchOptions,
  ): Promise<SearchResult[]>;

  // ==========================================================================
  // Visualization Operations
  // ==========================================================================

  /**
   * Get the complete graph data for a chat.
   * Returns all messages, branches, and checkpoints.
   */
  abstract getGraph(chatId: string): Promise<GraphData>;
}
