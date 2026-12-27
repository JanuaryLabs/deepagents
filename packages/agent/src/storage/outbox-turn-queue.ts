import type { PgBossTurnQueue } from '../queue/pg-boss.turn-queue.ts';
import {
  type ConsumeContext,
  type ConsumeOptions,
  type TransactionalTurnQueue,
  type TurnActivity,
  TurnQueue,
  type TurnRef,
} from '../queue/turn-queue.ts';
import type { OutboxRelay } from './outbox-relay.ts';
import type { Conversation, Outbox, TurnOutbox } from './outboxes.ts';
import type { SqliteAdmissionGate } from './sqlite-admission-gate.ts';
import type { StorageStart } from './storage-queues.ts';

/** Activity of a conversation whose queue reports `queued` while one of its turns waits in the outbox. */
function withOutboxed(activity: TurnActivity, outboxed: boolean): TurnActivity {
  if (activity === 'running') return activity;
  return outboxed ? 'queued' : activity;
}

/**
 * The embedded storage's turn queue: every push lands in the outbox and the
 * relay moves it to pg-boss, so turns of one chat reach pg-boss in push order
 * whether or not an admission pushed them. A conversation with a turn in the
 * outbox reports `queued`.
 *
 * Every verb awaits the storage's start first. The start sends what the outbox
 * holds through the relay and `parts.queue`, never through this queue, so it
 * does not wait for itself. `scope` waits for nothing: its admission did.
 */
export class OutboxTurnQueue extends TurnQueue {
  readonly #gate: SqliteAdmissionGate;
  readonly #turnOutbox: TurnOutbox;
  readonly #outboxes: readonly Outbox[];
  readonly #relay: OutboxRelay;
  readonly #queue: PgBossTurnQueue;
  readonly #start: StorageStart;

  constructor(parts: {
    gate: SqliteAdmissionGate;
    turnOutbox: TurnOutbox;
    /** Every outbox that keeps rows of a conversation: `forget` clears each. */
    outboxes: readonly Outbox[];
    relay: OutboxRelay;
    queue: PgBossTurnQueue;
    start: StorageStart;
  }) {
    super();
    this.#gate = parts.gate;
    this.#turnOutbox = parts.turnOutbox;
    this.#outboxes = parts.outboxes;
    this.#relay = parts.relay;
    this.#queue = parts.queue;
    this.#start = parts.start;
  }

  /** The view an admission pushes and counts through: its pushes are outbox rows of its transaction. */
  scope(): TransactionalTurnQueue {
    return {
      push: async (turn) => this.#turnOutbox.add(turn),
      getTurnActivity: async (conversation) => {
        const outboxed = this.#turnOutbox.holds(conversation);
        return withOutboxed(
          await this.#queue.getTurnActivity(conversation),
          outboxed,
        );
      },
    };
  }

  /** Resolves once the turn is in pg-boss. */
  async push(turn: TurnRef): Promise<void> {
    await this.#start();
    await this.#gate.call(async () => this.#turnOutbox.add(turn));
    await this.#relay.drain();
  }

  async getTurnActivity(conversation: Conversation): Promise<TurnActivity> {
    await this.#start();
    // Outbox first: the relay deletes a row only after pg-boss holds its job.
    const outboxed = await this.#gate.call(async () =>
      this.#turnOutbox.holds(conversation),
    );
    return withOutboxed(
      await this.#queue.getTurnActivity(conversation),
      outboxed,
    );
  }

  async getCurrentTurn(
    conversation: Conversation,
  ): Promise<TurnRef | undefined> {
    await this.#start();
    const outboxed = await this.#gate.call(async () =>
      this.#turnOutbox.oldestIn(conversation),
    );
    return (await this.#queue.getCurrentTurn(conversation)) ?? outboxed;
  }

  async cancel(streamId: string): Promise<void> {
    await this.#start();
    await this.#relay.between(async () => {
      await this.#gate.call(async () =>
        this.#turnOutbox.removeStream(streamId),
      );
      await this.#queue.cancel(streamId);
    });
  }

  async consume(
    handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>,
    options: ConsumeOptions,
  ): Promise<AsyncDisposable> {
    await this.#start();
    return this.#queue.consume(handler, options);
  }

  async resumeParked(chatId: string): Promise<void> {
    await this.#start();
    await this.#queue.resumeParked(chatId);
  }

  /** Outbox first: the relay deletes a row only after pg-boss holds its job. */
  async isLost(streamId: string, queuedSince: number): Promise<boolean> {
    await this.#start();
    const outboxed = await this.#gate.call(async () =>
      this.#turnOutbox.holdsStream(streamId),
    );
    return !outboxed && this.#queue.isLost(streamId, queuedSince);
  }

  async forget(conversation: Conversation): Promise<void> {
    await this.#start();
    await this.#relay.between(async () => {
      await this.#gate.call(async () => {
        for (const outbox of this.#outboxes)
          outbox.removeConversation(conversation);
      });
      await this.#queue.forget(conversation);
    });
  }
}
