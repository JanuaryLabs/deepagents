import type { PgBoss } from 'pg-boss';

import {
  PgBossTurnQueue,
  type PgBossTurnQueueOptions,
} from '../queue/pg-boss.turn-queue.ts';
import {
  PgBossWakeScheduler,
  type PgBossWakeSchedulerOptions,
} from '../queue/pg-boss.wake-scheduler.ts';
import type {
  ConsumeContext,
  ConsumeOptions,
  TurnActivity,
  TurnRef,
} from '../queue/turn-queue.ts';
import type { Wake } from '../queue/wake-scheduler.ts';
import type { SandboxIdleWake } from '../sandbox/sandbox-idle-wake.ts';
import type { Conversation } from './outboxes.ts';

/** Awaits the start of the storage; `AgentStorage.initialize`. */
export type StorageStart = () => Promise<void>;

/**
 * The turn queue of a storage on PgBoss: every verb awaits the storage's start
 * first. `initialize` and `bind` do not, because the start calls the one and an
 * admission, which waited for the start, the other.
 */
export class StorageTurnQueue extends PgBossTurnQueue {
  readonly #start: StorageStart;

  constructor(
    boss: PgBoss,
    options: PgBossTurnQueueOptions | undefined,
    start: StorageStart,
  ) {
    super(boss, options);
    this.#start = start;
  }

  override async push(turn: TurnRef): Promise<void> {
    await this.#start();
    await super.push(turn);
  }

  override async pushAs(id: string, turn: TurnRef): Promise<void> {
    await this.#start();
    await super.pushAs(id, turn);
  }

  override async getTurnActivity(
    conversation: Conversation,
  ): Promise<TurnActivity> {
    await this.#start();
    return super.getTurnActivity(conversation);
  }

  override async getCurrentTurn(
    conversation: Conversation,
  ): Promise<TurnRef | undefined> {
    await this.#start();
    return super.getCurrentTurn(conversation);
  }

  override async cancel(streamId: string): Promise<void> {
    await this.#start();
    await super.cancel(streamId);
  }

  override async consume(
    handler: (turn: TurnRef, context: ConsumeContext) => Promise<void>,
    options: ConsumeOptions,
  ): Promise<AsyncDisposable> {
    await this.#start();
    return super.consume(handler, options);
  }

  override async resumeParked(chatId: string): Promise<void> {
    await this.#start();
    await super.resumeParked(chatId);
  }

  override async isLost(
    streamId: string,
    queuedSince: number,
  ): Promise<boolean> {
    await this.#start();
    return super.isLost(streamId, queuedSince);
  }

  override async forget(conversation: Conversation): Promise<void> {
    await this.#start();
    await super.forget(conversation);
  }
}

/**
 * The sandbox idle wakes of a storage: every verb awaits the storage's start
 * first. `initialize` and `bind` do not, as in `StorageTurnQueue`.
 */
export class StorageIdleWakes extends PgBossWakeScheduler<SandboxIdleWake> {
  readonly #start: StorageStart;

  constructor(
    boss: PgBoss,
    options: PgBossWakeSchedulerOptions,
    start: StorageStart,
  ) {
    super(boss, options);
    this.#start = start;
  }

  override async schedule(wake: Wake<SandboxIdleWake>): Promise<void> {
    await this.#start();
    await super.schedule(wake);
  }

  override async cancel(id: string): Promise<void> {
    await this.#start();
    await super.cancel(id);
  }

  override async consume(
    handler: (wake: Wake<SandboxIdleWake>) => Promise<void>,
  ): Promise<AsyncDisposable> {
    await this.#start();
    return super.consume(handler);
  }
}
