import assert from 'node:assert/strict';

import {
  type ConsumeContext,
  type ConsumeOptions,
  TurnQueue,
  type TurnRef,
} from '@deepagents/agent';

export type TurnConsumer = {
  handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>;
  options: ConsumeOptions;
};

/**
 * Holds turns until a test runs one, so the test decides when each turn
 * executes. A delivery follows the TurnQueue contract as PgBossTurnQueue
 * does: a handler that throws is reported through `onOrphaned`, and every
 * delivery then settles through `onSettled`. A rejection of either propagates
 * out of the call that ran the turn. A turn that parks is a fault in this
 * queue: its `park` throws, and the turn is reported through `onOrphaned`.
 */
export class ControlledTurnQueue extends TurnQueue {
  readonly turns: TurnRef[] = [];
  readonly #consumers = new Set<TurnConsumer>();

  override async push(turn: TurnRef) {
    this.turns.push(turn);
  }

  override async getTurnActivity(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<'idle' | 'queued' | 'running'> {
    return this.turns.some(
      (turn) =>
        turn.chatId === conversation.chatId &&
        turn.userId === conversation.userId,
    )
      ? 'queued'
      : 'idle';
  }

  override async getCurrentTurn(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<TurnRef | undefined> {
    return this.turns.find(
      (turn) =>
        turn.chatId === conversation.chatId &&
        turn.userId === conversation.userId,
    );
  }

  override async cancel(streamId: string): Promise<void> {
    const remaining = this.turns.filter((turn) => turn.streamId !== streamId);
    this.turns.splice(0, this.turns.length, ...remaining);
  }

  override async consume(
    handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>,
    options: ConsumeOptions,
  ): Promise<AsyncDisposable> {
    const consumer = { handler, options };
    this.#consumers.add(consumer);
    return {
      [Symbol.asyncDispose]: async () => {
        this.#consumers.delete(consumer);
      },
    };
  }

  override async resumeParked(): Promise<void> {}

  override async isLost(): Promise<boolean> {
    return false;
  }

  override async forget(
    conversation: Pick<TurnRef, 'chatId' | 'userId'>,
  ): Promise<void> {
    const remaining = this.turns.filter(
      (turn) =>
        turn.chatId !== conversation.chatId ||
        turn.userId !== conversation.userId,
    );
    this.turns.splice(0, this.turns.length, ...remaining);
  }

  async runNext(): Promise<void> {
    await this.#run(this.turns.at(0), 'expected a queued turn');
  }

  async runNextFor(chatId: string): Promise<void> {
    await this.#run(
      this.turns.find((turn) => turn.chatId === chatId),
      `expected a queued turn for ${chatId}`,
    );
  }

  async #run(turn: TurnRef | undefined, missing: string): Promise<void> {
    assert.ok(turn, missing);
    this.turns.splice(this.turns.indexOf(turn), 1);
    await this.deliver(turn, this.consumer);
  }

  protected get consumer(): TurnConsumer {
    const consumer = [...this.#consumers].at(0);
    assert.ok(consumer, 'expected a running worker');
    return consumer;
  }

  protected async deliver(
    turn: TurnRef,
    consumer: TurnConsumer,
  ): Promise<void> {
    try {
      await consumer.handler(turn, {
        signal: new AbortController().signal,
        park: async () => {
          throw new Error('turn unexpectedly parked');
        },
      });
    } catch (error) {
      await consumer.options.onOrphaned(
        turn,
        Error.isError(error) ? error.message : String(error),
      );
    }
    await consumer.options.onSettled(turn);
  }
}
