/** A use of a chat's sandbox outside a turn: a plugin borrowed it. */
export interface SandboxUse {
  /** The chat's lastTurnId at the use; null before any turn. */
  turnId: string | null;
  /** In epoch milliseconds, by the clock of the store's database. */
  usedAt: number;
}
