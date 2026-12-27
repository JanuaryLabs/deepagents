export type Signal = AbortSignal | undefined;

/** The SQL of one engine for each verb of the tombstones; `DeletedConversationStore` has the rest. */
export interface DeletedConversationDriver {
  /**
   * Makes the table fit. Undefined when nothing is left to wait for, so that a
   * SQLite verb runs its SQL before its call returns.
   */
  provision(signal: Signal): Promise<void> | undefined;
  has(chatId: string, signal: Signal): Promise<boolean>;
  /** Keeps an earlier record of the chat. */
  add(chatId: string, deletedAt: number, signal: Signal): Promise<void>;
}
