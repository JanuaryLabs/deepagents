import type { SandboxUse } from '../sandbox-use.ts';

export type Signal = AbortSignal | undefined;

/** The SQL of one engine for each verb of the last uses; `SandboxUseStore` has the rest. */
export interface SandboxUseDriver {
  /**
   * Makes the table fit. Undefined when nothing is left to wait for, so that a
   * SQLite verb runs its SQL before its call returns.
   */
  provision(signal: Signal): Promise<void> | undefined;
  lastUse(chatId: string, signal: Signal): Promise<SandboxUse | undefined>;
  /** Keeps the recorded time when it is later, and gives the time it stored. */
  record(
    chatId: string,
    turnId: string | null,
    signal: Signal,
  ): Promise<number>;
  forget(chatId: string, signal: Signal): Promise<void>;
}
