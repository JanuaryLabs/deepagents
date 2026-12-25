import { type Clock, Lock } from '@zukhruf/async';
import { durableWrite } from '@zukhruf/fs';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pLimit from 'p-limit';
import z from 'zod';

export interface CheckpointOptions {
  /** Path to the checkpoint file */
  path: string;
  /** Hash to detect config changes - if changed, checkpoint is invalidated */
  configHash?: string;
  /** The clock of the waits of a save that retries a busy file. */
  clock: Clock;
}

/**
 * Codec for encoding/decoding values during checkpoint operations.
 * A checkpoint file is read back from disk, so decode() receives whatever
 * JSON holds there and must throw when it does not fit. Use {@link jsonCodec}
 * for plain JSON values; write a codec when storing objects with methods
 * (like Teachables) that need to be serialized to plain JSON and restored
 * with their methods.
 */
export interface Codec<T> {
  /** Convert runtime value to JSON-serializable format */
  encode: (value: T) => unknown;
  /** Convert stored JSON back to runtime value, throwing when it does not fit */
  decode: (stored: unknown) => T;
}

/**
 * Codec for values that are already plain JSON: stores them as they are and
 * validates them against the schema when they are read back.
 */
export function jsonCodec<T>(schema: z.ZodType<T>): Codec<T> {
  return { encode: (value) => value, decode: (stored) => schema.parse(stored) };
}

// The file shape save() writes.
const pointData = z.object({
  committed: z.boolean(),
  entries: z.array(
    z.object({ inputHash: z.string(), output: z.unknown().optional() }),
  ),
});

const checkpointFile = z.object({
  configHash: z.string().optional(),
  points: z.record(z.string(), pointData),
});

type PointData = z.infer<typeof pointData>;

type CheckpointFile = z.infer<typeof checkpointFile>;

const checkpointUnreadableMarker = Symbol('CheckpointUnreadableError');

/**
 * A checkpoint file exists but does not hold a checkpoint: it is not JSON, or
 * its JSON does not have the shape that save() writes. The file is left as it
 * is, so the outputs it stores are not lost; `cause` holds the parse error.
 */
export class CheckpointUnreadableError extends Error {
  [checkpointUnreadableMarker]: true;
  readonly path: string;

  constructor(path: string, options: { cause: unknown }) {
    super(`Checkpoint file ${path} cannot be read`, options);
    this.name = 'CheckpointUnreadableError';
    this.path = path;
    this[checkpointUnreadableMarker] = true;
  }

  static isInstance(error: unknown): error is CheckpointUnreadableError {
    if (!(error instanceof CheckpointUnreadableError)) return false;
    // An object can have the prototype without the constructor's marker.
    const candidate: Partial<CheckpointUnreadableError> = error;
    return candidate[checkpointUnreadableMarker] === true;
  }
}

export class Checkpoint {
  private points: Record<string, PointData>;
  private path: string;
  private configHash: string | undefined;
  readonly #clock: Clock;
  readonly #writes = new Lock();
  #changes = 0;
  #writtenChanges = 0;

  private constructor(
    path: string,
    configHash: string | undefined,
    clock: Clock,
    points: Record<string, PointData>,
  ) {
    this.points = points;
    this.path = path;
    this.configHash = configHash;
    this.#clock = clock;
  }

  /**
   * Load checkpoint from file, or return empty checkpoint if none exists.
   * A changed config hash starts fresh. A file that is not JSON, or whose JSON
   * is not a checkpoint, rejects with {@link CheckpointUnreadableError} and
   * stays as it is.
   */
  static async load(options: CheckpointOptions): Promise<Checkpoint> {
    const { path, configHash, clock } = options;

    let content: string;
    try {
      content = readFileSync(path, 'utf-8');
    } catch (error) {
      const isMissing =
        Error.isError(error) && 'code' in error && error.code === 'ENOENT';
      if (!isMissing) throw error;
      console.log('Starting new checkpoint');
      return new Checkpoint(path, configHash, clock, {});
    }

    let file: CheckpointFile;
    try {
      file = checkpointFile.parse(JSON.parse(content));
    } catch (error) {
      throw new CheckpointUnreadableError(path, { cause: error });
    }

    if (
      configHash !== undefined &&
      configHash !== '' &&
      file.configHash !== undefined &&
      file.configHash !== '' &&
      file.configHash !== configHash
    ) {
      console.log('⚠ Config changed, starting fresh');
      return new Checkpoint(path, configHash, clock, {});
    }

    const points = file.points;
    const totalEntries = Object.values(points).reduce(
      (sum, p) => sum + p.entries.length,
      0,
    );
    console.log(`✓ Resuming from checkpoint (${totalEntries} entries)`);
    return new Checkpoint(path, configHash, clock, points);
  }

  /**
   * Run a single computation with checkpointing.
   * If already completed, returns cached value.
   *
   * @param key - Unique identifier for this computation
   * @param computation - Async function that produces the value
   * @param codec - Codec that stores the value and restores it on resume
   */
  async run<T>(
    key: string,
    computation: () => Promise<T>,
    codec: Codec<T>,
  ): Promise<T> {
    // Use fixed input hash for single-value runs
    return this.point(key, codec).through('single', computation);
  }

  /**
   * Create a resumable checkpoint point for iterative operations.
   *
   * @param step - Unique identifier for this checkpoint point
   * @param codec - Codec that stores each output and restores it on resume
   */
  point<T>(step: string, codec: Codec<T>): Point<T> {
    this.points[step] ??= { committed: false, entries: [] };
    return new Point(this.points[step], codec, () => this.save());
  }

  /**
   * Process each input with automatic checkpointing and concurrency.
   *
   * @param step - Unique identifier for this checkpoint
   * @param inputs - Items to process
   * @param process - Function to process each input
   * @param codec - Codec that stores each output and restores it on resume
   * @param options - Optional settings like concurrency
   * @returns All outputs (use `.flat()` if outputs are arrays)
   */
  async each<I, O>(
    step: string,
    inputs: Iterable<I>,
    process: (input: I) => Promise<O>,
    codec: Codec<O>,
    options?: { concurrency?: number },
  ): Promise<O[]> {
    const point = this.point(step, codec);
    const limit = pLimit(options?.concurrency ?? 1);

    const inputArray = Array.from(inputs);
    await Promise.all(
      inputArray.map((input) =>
        limit(() => point.through(input, () => process(input))),
      ),
    );

    await point.commit();
    return point.values();
  }

  /**
   * Get clean output from all completed points.
   * Single-entry points return the value directly, multi-entry return arrays.
   */
  getOutput(): Record<string, unknown> {
    const output: Record<string, unknown> = {};
    for (const [key, pointData] of Object.entries(this.points)) {
      if (pointData.entries.length === 1) {
        output[key] = pointData.entries[0].output;
      } else {
        output[key] = pointData.entries.map((e) => e.output);
      }
    }
    return output;
  }

  /** Get the file path where checkpoint is stored */
  getPath(): string {
    return this.path;
  }

  /**
   * Writes one snapshot at a time, so an older snapshot never lands after a
   * newer one. Each write takes the snapshot when it starts, so a save that
   * waited behind a write that already holds its change writes nothing.
   */
  private save(): Promise<void> {
    this.#changes += 1;
    return this.#writes.run(
      async () => {
        const changes = this.#changes;
        if (changes === this.#writtenChanges) return;
        const file: CheckpointFile = {
          configHash: this.configHash,
          points: this.points,
        };
        await durableWrite(this.path, JSON.stringify(file, null, 2), {
          clock: this.#clock,
        });
        this.#writtenChanges = changes;
      },
      { signal: undefined },
    );
  }
}

function jsonDigest(value: unknown): string {
  return hash('md5', JSON.stringify(value));
}

/**
 * A checkpoint point for tracking iterative operations.
 * Uses input hashing to determine if an operation was already processed.
 */
export class Point<T> {
  #stored: Map<string, unknown>;
  private data: PointData;
  private codec: Codec<T>;
  private persist: () => Promise<void>;

  constructor(data: PointData, codec: Codec<T>, persist: () => Promise<void>) {
    this.#stored = new Map(data.entries.map((e) => [e.inputHash, e.output]));
    this.data = data;
    this.codec = codec;
    this.persist = persist;
  }

  /**
   * Execute computation if input wasn't processed before.
   * Returns the decoded stored output if input hash exists, otherwise
   * executes, saves the encoded output, and returns the computed value.
   */
  async through(input: unknown, compute: () => Promise<T>): Promise<T> {
    const inputHash = jsonDigest(input);

    if (this.#stored.has(inputHash)) {
      return this.codec.decode(this.#stored.get(inputHash));
    }

    const value = await compute();
    const output = this.codec.encode(value);
    this.data.entries.push({ inputHash, output });
    this.#stored.set(inputHash, output);
    await this.persist();
    return value;
  }

  /** Mark this point as complete. */
  async commit(): Promise<void> {
    this.data.committed = true;
    await this.persist();
  }

  /** Check if this point has been committed. */
  isCommitted(): boolean {
    return this.data.committed;
  }

  /** Get all outputs from this point. */
  values(): T[] {
    return this.data.entries.map((e) => this.codec.decode(e.output));
  }
}

/**
 * Generate a hash from a config object for checkpoint invalidation.
 * If config changes, the checkpoint will be invalidated and pipeline restarts.
 */
export function hashConfig(config: Record<string, unknown>): string {
  return hash('md5', JSON.stringify(config));
}
