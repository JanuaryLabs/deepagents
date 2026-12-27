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

/**
 * The messages that a walk up a chain follows from its head: a chain that
 * loops on itself ends there.
 */
export const MAX_CHAIN = 100_000;

export type Signal = AbortSignal | undefined;

/** The rows of one chat that `getGraph` draws, each list oldest first. */
export interface StoredGraph {
  readonly messages: readonly Pick<
    MessageData,
    'id' | 'parentId' | 'name' | 'data' | 'createdAt'
  >[];
  readonly branches: GraphBranch[];
  readonly checkpoints: GraphCheckpoint[];
}

export interface Search {
  readonly query: string;
  readonly roles: readonly string[];
  readonly limit: number;
}

/**
 * The SQL of one engine for each verb of the context store; `ContextStore` has
 * the rest. A method that needs an existing chat rejects with
 * `ChatNotFoundError`, because only the engine's own failure tells it.
 */
export interface ContextDriver {
  /**
   * Makes the tables fit. Undefined when nothing is left to wait for, so that
   * a SQLite verb runs its SQL before its call returns.
   */
  provision(signal: Signal): Promise<void> | undefined;
  createChat(chat: ChatData, signal: Signal): Promise<StoredChatData>;
  upsertChat(chat: ChatData, signal: Signal): Promise<StoredChatData>;
  getChat(chatId: string, signal: Signal): Promise<StoredChatData | undefined>;
  updateChat(
    chatId: string,
    update: ChatUpdater,
    signal: Signal,
  ): Promise<StoredChatData>;
  listChats(options: ListChatsOptions, signal: Signal): Promise<ChatInfo[]>;
  deleteChat(
    chatId: string,
    userId: string | undefined,
    signal: Signal,
  ): Promise<boolean>;
  /** Stores every message, or none. */
  addMessages(messages: readonly MessageData[], signal: Signal): Promise<void>;
  /** False when no message has the id. */
  setMessageParent(
    messageId: string,
    parentId: string | null,
    signal: Signal,
  ): Promise<boolean>;
  getMessage(
    messageId: string,
    signal: Signal,
  ): Promise<MessageData | undefined>;
  getMessageChain(headId: string, signal: Signal): Promise<MessageData[]>;
  hasChildren(messageId: string, signal: Signal): Promise<boolean>;
  createBranch(branch: BranchData, signal: Signal): Promise<void>;
  getBranch(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<BranchData | undefined>;
  getActiveBranch(
    chatId: string,
    signal: Signal,
  ): Promise<BranchData | undefined>;
  setActiveBranch(
    chatId: string,
    branchId: string,
    signal: Signal,
  ): Promise<void>;
  updateBranchHead(
    branchId: string,
    messageId: string | null,
    expectedHeadMessageId: string | null,
    signal: Signal,
  ): Promise<boolean>;
  listBranches(chatId: string, signal: Signal): Promise<BranchInfo[]>;
  createCheckpoint(checkpoint: CheckpointData, signal: Signal): Promise<void>;
  getCheckpoint(
    chatId: string,
    name: string,
    signal: Signal,
  ): Promise<CheckpointData | undefined>;
  listCheckpoints(chatId: string, signal: Signal): Promise<CheckpointInfo[]>;
  deleteCheckpoint(chatId: string, name: string, signal: Signal): Promise<void>;
  searchMessages(
    chatId: string,
    search: Search,
    signal: Signal,
  ): Promise<SearchResult[]>;
  getGraph(chatId: string, signal: Signal): Promise<StoredGraph>;
}

/** What the search index holds of a message: its text, or the JSON of its data. */
export function indexedText(data: unknown): string {
  return typeof data === 'string' ? data : JSON.stringify(data);
}
