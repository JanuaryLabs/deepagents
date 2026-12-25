/** A use of a chat's sandbox outside a turn: a plugin borrowed it. */
export interface SandboxUse {
  /** The chat's lastTurnId at the use; null before any turn. */
  turnId: string | null;
  /** In epoch milliseconds, by the clock of the store's database. */
  usedAt: number;
}

/**
 * The last use of each chat's sandbox outside a turn, so a stop armed for an
 * earlier use can be told from the stop of the last one. A turn's end is not
 * recorded here: its stream holds it, and the turn's id on a use says which
 * turn the use came after.
 */
export abstract class SandboxUseStore {
  /** The last use of the sandbox of chat `chatId`, if one is recorded. */
  abstract lastUse(chatId: string): Promise<SandboxUse | undefined>;

  /**
   * Records a use of the sandbox of chat `chatId` after the turn `turnId`, at
   * the database's time or at the recorded last use's when that is later.
   * Resolves with the time recorded.
   */
  abstract record(chatId: string, turnId: string | null): Promise<number>;

  /** Removes the last use of the sandbox of chat `chatId`. */
  abstract forget(chatId: string): Promise<void>;
}
