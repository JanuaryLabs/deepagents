import type {
  ListStreamIdsOptions,
  StreamChunkData,
  StreamData,
  StreamStatus,
  StreamUpdate,
  StreamUpdateResult,
  StreamUpdater,
} from '../stream-data.ts';

export type Signal = AbortSignal | undefined;

/** A change of a stream that happens only from some statuses. */
export interface StreamTransition {
  readonly from: readonly StreamStatus[];
  readonly update: StreamUpdate;
}

/** The transition of a stream that a batch of chunks ends. */
export interface StreamEnd extends StreamTransition {
  readonly streamId: string;
}

/** A chunk whose data is not checked yet. */
export interface StoredChunk {
  readonly streamId: string;
  readonly seq: number;
  readonly data: unknown;
  readonly createdAt: number;
}

/** The SQL of one engine for each verb of the stream store; `StreamStore` has the rest. */
export interface StreamDriver {
  /**
   * Makes the tables fit. Undefined when nothing is left to wait for, so that
   * a SQLite verb runs its SQL before its call returns.
   */
  provision(signal: Signal): Promise<void> | undefined;
  createStream(stream: StreamData, signal: Signal): Promise<void>;
  /**
   * Stores the stream (`created`), or gives the one that has its id. Undefined
   * when that one was deleted before it could be read.
   */
  registerStream(
    stream: StreamData,
    signal: Signal,
  ): Promise<{ stream: StreamData; created: boolean } | undefined>;
  getStream(streamId: string, signal: Signal): Promise<StreamData | undefined>;
  getStreamStatus(
    streamId: string,
    signal: Signal,
  ): Promise<StreamStatus | undefined>;
  /** The oldest stream first. */
  listStreamIds(
    options: ListStreamIdsOptions,
    signal: Signal,
  ): Promise<string[]>;
  /** Calls `update` while it holds the write lock of the stream. Undefined when no stream has the id. */
  updateStream(
    streamId: string,
    update: StreamUpdater,
    signal: Signal,
  ): Promise<StreamUpdateResult | undefined>;
  /** Changes nothing when the stream has another status, or no stream has the id. */
  transition(
    streamId: string,
    transition: StreamTransition,
    signal: Signal,
  ): Promise<void>;
  /** Stores every chunk and runs every end, or nothing. */
  appendChunks(
    chunks: readonly StreamChunkData[],
    ends: readonly StreamEnd[],
    signal: Signal,
  ): Promise<void>;
  /** In the order of `seq`. */
  getChunks(
    streamId: string,
    range: { readonly fromSeq?: number; readonly limit?: number },
    signal: Signal,
  ): Promise<StoredChunk[]>;
  deleteStream(streamId: string, signal: Signal): Promise<void>;
  /**
   * Stores `stream` in place of the one with its id, whose chunks go. `check`
   * gets the old status first, undefined when no stream has the id, and what
   * it throws leaves everything as it was.
   */
  replaceStream(
    stream: StreamData,
    check: (status: StreamStatus | undefined) => void,
    signal: Signal,
  ): Promise<void>;
}

/** The columns that `update` sets, with their values. `columns` names the column of each member. */
export function assignments(
  update: StreamUpdate,
  columns: readonly (readonly [keyof StreamUpdate, string])[],
): { readonly column: string; readonly value: string | number | null }[] {
  return columns.flatMap(([member, column]) => {
    const value = update[member];
    return value === undefined ? [] : [{ column, value }];
  });
}
