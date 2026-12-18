import type { Adapter, Diagnostic } from './adapter.ts';
import type { Trajectory } from './atif.ts';
import type { MemoryWrite, PersistedOutput } from './facts.ts';

/**
 * The common store (ADR 0013): every agent's store lists its sessions and
 * reads its memory writes and persisted outputs the same way, so a consumer
 * that holds a list of stores names no agent. Each store keeps its own
 * methods beside these.
 */
export interface Store<Session> {
  /** The adapter that reads this store's sessions. */
  readonly adapter: Adapter<Session>;
  /** Each session changed at or after `since`, newest first. */
  sessions(options: { since: Date }): AsyncIterable<Listing<Session>>;
  /**
   * Each write the trajectory made to the session's memory, and the
   * diagnostics of reading them (ADR 0004: nothing dropped without a count);
   * no writes for an agent with no memory folder.
   */
  memoryWrites(
    listing: Listing<Session>,
    trajectory: Trajectory,
  ): Promise<MemoryWrites>;
  /**
   * The full text of each tool output that the agent saved outside its
   * transcript, which keeps only a preview of it, and the diagnostics of
   * reading them (ADR 0004); none for an agent that saves no output elsewhere.
   */
  persistedOutputs(
    listing: Listing<Session>,
    trajectory: Trajectory,
  ): Promise<PersistedOutputs>;
}

/** The memory writes of one session, with the diagnostics of reading them. */
export interface MemoryWrites {
  readonly writes: readonly MemoryWrite[];
  readonly diagnostics: readonly Diagnostic[];
}

/** The tool outputs one session saved outside its transcript, with the diagnostics of reading them. */
export interface PersistedOutputs {
  readonly outputs: readonly PersistedOutput[];
  readonly diagnostics: readonly Diagnostic[];
}

/** One listed session and what the store knows of it without reading it whole. */
export interface Listing<Session> {
  readonly session: Session;
  /** The session's id: the Claude Code session id, the Codex root thread id. */
  readonly id: string;
  /** The folder the session ran in; undefined when its head records none. */
  readonly cwd: string | undefined;
  /** No person at the keyboard: Claude Code `entrypoint: 'sdk-cli'`, Codex `source: 'exec'`. */
  readonly headless: boolean;
  /** The change time that `since` compares: the newest file time of the session's files. */
  readonly changed: Date;
}
