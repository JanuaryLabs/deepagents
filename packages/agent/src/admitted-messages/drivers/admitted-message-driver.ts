export type Signal = AbortSignal | undefined;

/** The SQL of one engine for each verb of the digests; `AdmittedMessageStore` has the rest. */
export interface AdmittedMessageDriver {
  /**
   * Makes the table fit. Undefined when nothing is left to wait for, so that a
   * SQLite verb runs its SQL before its call returns.
   */
  provision(signal: Signal): Promise<void> | undefined;
  /** The rows of the turn, each with its `digest`. */
  digests(turnId: string, signal: Signal): Promise<unknown>;
  record(
    turnId: string,
    chatId: string,
    digest: string,
    signal: Signal,
  ): Promise<void>;
  forget(chatId: string, signal: Signal): Promise<void>;
}
