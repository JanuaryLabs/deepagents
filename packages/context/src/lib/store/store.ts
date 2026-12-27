/**
 * The data of the graph-based context store, and its errors.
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
