import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { suite, test } from '@zukhruf/parameterized-test';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor as pollFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { type UIMessage, isTextUIPart, isToolUIPart } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import {
  type ConstructorOptions,
  type FindJobsOptions,
  PgBoss,
  type Queue,
  TestClock,
  type WorkHandler,
  type WorkOptions,
  fromPglite,
} from 'pg-boss';
import { z } from 'zod';

import type {
  AgentDeclaration,
  AgentHost,
  PgBossTurnQueueOptions,
  TurnRef,
} from '@deepagents/agent';
import {
  AgentRuntime,
  PgBossTurnQueue,
  PostgresAgentStorage,
  defineStack,
  defineTool,
} from '@deepagents/agent';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { deliveredLater } from '../testing/delivered-later.fixture.ts';
import {
  textResult,
  toolCallResult,
} from '../testing/stream-results.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** The storage on the pool of `options`, with its tables in `public`; the runtime initializes it. */
function openPostgresStorage(
  options: Omit<
    Extract<
      ConstructorParameters<typeof PostgresAgentStorage>[0],
      { pool: unknown }
    >,
    'database'
  >,
) {
  return new PostgresAgentStorage({
    ...options,
    database: new PostgresDatabase(new NodePostgresQueryable(options.pool), {
      schema: 'public',
    }),
  });
}

const testPostgres = new Postgres({ environment: process.env });

/** The addressing every queued `TurnRef` payload carries. */
const queuedTurnSchema = z.looseObject({
  streamId: z.string(),
  chatId: z.string(),
  userId: z.string(),
  kind: z.enum(['message', 'recovery', 'mailbox']),
});

/**
 * Behavioral contract every TurnQueue implementation must pass.
 *
 * The runtime is built on exactly these guarantees — several of which the
 * pg-boss implementation gets from backend-specific behavior (duplicate job
 * id resolves null, job rows retained after completion, key blocking on
 * failure). This suite pins them as observable behavior so swapping or
 * upgrading a backend cannot silently change the semantics.
 *
 */
interface TurnQueueHarness extends AsyncDisposable {
  queue: PgBossTurnQueue;
  boss: PgBoss;
}

interface PostgresQueueHarness extends TurnQueueHarness {
  connectionString: string;
}

interface PostgresQueueHarnessOptions {
  boss?: Pick<
    ConstructorOptions,
    'clock' | 'monitorIntervalSeconds' | 'superviseIntervalSeconds'
  >;
  queue?: PgBossTurnQueueOptions;
}

interface TurnQueueContract {
  name: string;
  makeQueue: () => Promise<TurnQueueHarness>;
}

function waitFor(
  t: TestContext,
  condition: () => boolean,
  what: string,
): Promise<void> {
  return pollFor(
    () => assert.ok(condition(), `timed out waiting for: ${what}`),
    { signal: t.signal, interval: 25 },
  );
}

async function waitForAsync(
  condition: () => Promise<boolean>,
  what: string,
  signal: AbortSignal,
) {
  await pollFor(
    async () => assert.ok(await condition(), `timed out waiting for: ${what}`),
    { signal, interval: 25 },
  );
}

type MessageRef = Extract<TurnRef, { kind: 'message' }>;

/** What the user asked in `turn`; the contract pushes only message turns. */
function question(turn: TurnRef): string {
  if (turn.kind !== 'message') {
    throw new Error('contract test only pushes message turns');
  }
  const part = turn.message.parts.find((part) => part.type === 'text');
  assert.ok(part);
  return part.text;
}

/** Deliberately NOT a UUID — ids are opaque strings as far as the port goes. */
function ref(chat: string, n: number): MessageRef {
  return {
    kind: 'message',
    streamId: `turn/${chat}#${n}:${crypto.randomUUID()}`,
    chatId: chat,
    userId: 'u1',
    message: {
      id: `message-${n}`,
      role: 'user',
      parts: [{ type: 'text', text: `input-${n}` }],
    },
    trigger: 'submit-message',
  };
}

function recoveryRef(chat: string): Extract<TurnRef, { kind: 'recovery' }> {
  return {
    kind: 'recovery',
    mode: 'handoff',
    streamId: `turn/${chat}#recovery:${crypto.randomUUID()}`,
    chatId: chat,
    userId: 'u1',
  };
}

const unobserved = {
  onOrphaned: async () => {},
  onSettled: async () => {},
};

type ConsumeHandler = Parameters<PgBossTurnQueue['consume']>[0];
type ConsumeOptions = Parameters<PgBossTurnQueue['consume']>[1];

/**
 * Shows that a consumer has claimed past every older turn. pg-boss claims the
 * oldest eligible job first, so once a probe pushed to a chat of its own is
 * delivered, an older turn that has not been delivered was not eligible.
 */
class ClaimProbe {
  readonly #delivered = new Set<string>();
  readonly #queue: PgBossTurnQueue;

  constructor(queue: PgBossTurnQueue) {
    this.#queue = queue;
  }

  /** Consumes as `handler` and `options` say, which see no probe. */
  consume(
    handler: ConsumeHandler,
    options: ConsumeOptions,
  ): Promise<AsyncDisposable> {
    return this.#queue.consume(
      async (turn, context) => {
        if (this.#isProbe(turn)) {
          this.#delivered.add(turn.streamId);
          return;
        }
        await handler(turn, context);
      },
      {
        ...options,
        onSettled: async (turn) => {
          if (!this.#isProbe(turn)) await options.onSettled(turn);
        },
      },
    );
  }

  /** Resolves once the consumer has claimed twice after the call. */
  async claimed(t: TestContext): Promise<void> {
    for (const n of [1, 2]) {
      const probe = ref(`claim-probe-${crypto.randomUUID()}`, n);
      await this.#queue.push(probe);
      await waitFor(
        t,
        () => this.#delivered.has(probe.streamId),
        `claim probe ${n}`,
      );
    }
  }

  #isProbe(turn: TurnRef): boolean {
    return turn.chatId.startsWith('claim-probe-');
  }
}

const turnQueueContracts = [
  {
    name: 'PgBossTurnQueue (postgres)',
    makeQueue: postgresQueueHarness,
  },
  {
    name: 'PgBossTurnQueue (pglite)',
    makeQueue: pgliteQueueHarness,
  },
] satisfies TurnQueueContract[];

void suite.each(turnQueueContracts, (contract) =>
  suite(`TurnQueue contract — ${contract.name}`, () => {
    test('delivers a turn pushed before any consumer existed, payload intact', async (t) => {
      await using h = await contract.makeQueue();
      const pushed = ref('durable', 1);
      await h.queue.push(pushed);

      const seen: TurnRef[] = [];
      await using _consumer = await h.queue.consume(async (turn) => {
        seen.push(turn);
      }, unobserved);

      await waitFor(t, () => seen.length === 1, 'late consumer receives turn');
      assert.deepStrictEqual(seen[0], pushed);
    });

    test('reports queued and active scheduler work until the turn settles', async (t) => {
      await using h = await contract.makeQueue();
      const turn = ref('status', 1);
      const conversation = { chatId: turn.chatId, userId: turn.userId };
      assert.equal(await h.queue.getTurnActivity(conversation), 'idle');

      await h.queue.push(turn);
      assert.equal(await h.queue.getTurnActivity(conversation), 'queued');

      const started: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      await using _consumer = await h.queue.consume(async () => {
        started.resolve();
        await release.promise;
      }, unobserved);
      try {
        await untilAborted(started.promise, t.signal);
        assert.equal(await h.queue.getTurnActivity(conversation), 'running');

        release.resolve();
        await waitForAsync(
          async () => (await h.queue.getTurnActivity(conversation)) === 'idle',
          'settled turn disappears from scheduler status',
          t.signal,
        );
      } finally {
        release.resolve();
      }
    });

    test('finds and cancels every copy of the oldest queued stream id', async (t) => {
      await using h = await contract.makeQueue();
      const first = ref('interrupt-queued', 1);
      const second = ref('interrupt-queued', 2);
      await h.queue.push(first);
      await h.queue.push(first);
      await h.queue.push(second);

      assert.deepStrictEqual(
        await h.queue.getCurrentTurn({
          chatId: first.chatId,
          userId: first.userId,
        }),
        first,
      );
      await h.queue.cancel(first.streamId);
      assert.deepStrictEqual(
        await h.queue.getCurrentTurn({
          chatId: first.chatId,
          userId: first.userId,
        }),
        second,
      );

      const seen: TurnRef[] = [];
      await using _consumer = await h.queue.consume(async (turn) => {
        seen.push(turn);
      }, unobserved);
      await waitFor(
        t,
        () => seen.length === 1,
        'successor runs after cancellation',
      );
      assert.deepStrictEqual(seen, [second]);
    });

    test('cancelling an active turn aborts its handler without overlapping its successor', async (t) => {
      await using h = await contract.makeQueue();
      const first = ref('interrupt-active', 1);
      const second = ref('interrupt-active', 2);
      await h.queue.push(first);
      await h.queue.push(second);

      const started: PromiseWithResolvers<void> = Promise.withResolvers();
      const aborted: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const seen: TurnRef[] = [];
      const probe = new ClaimProbe(h.queue);
      await using _consumer = await probe.consume(
        async (turn, context) => {
          if (turn.streamId !== first.streamId) {
            seen.push(turn);
            return;
          }
          started.resolve();
          await once(context.signal, 'abort');
          aborted.resolve();
          await release.promise;
        },
        { ...unobserved, concurrency: 2 },
      );

      try {
        await untilAborted(started.promise, t.signal);
        assert.deepStrictEqual(
          await h.queue.getCurrentTurn({
            chatId: first.chatId,
            userId: first.userId,
          }),
          first,
        );
        await h.queue.cancel(first.streamId);
        await untilAborted(aborted.promise, t.signal);
        await probe.claimed(t);
        const overlapped = seen.length > 0;
        const ownerWhileInterrupted = await h.queue.getCurrentTurn({
          chatId: first.chatId,
          userId: first.userId,
        });
        release.resolve();
        assert.equal(
          overlapped,
          false,
          'strict FIFO key stays owned until the interrupted handler exits',
        );
        assert.deepStrictEqual(
          ownerWhileInterrupted,
          first,
          'the active row remains the scheduler owner while its handler exits',
        );
        await waitFor(
          t,
          () => seen.length === 1,
          'successor runs after active abort',
        );
        assert.deepStrictEqual(seen, [second]);
        await waitForAsync(
          async () =>
            (await h.queue.getTurnActivity({
              chatId: first.chatId,
              userId: first.userId,
            })) === 'idle',
          'interrupted and successor rows are commit-deleted',
          t.signal,
        );
      } finally {
        release.resolve();
      }
    });

    test('a duplicate push never delivers concurrently, out of order, or not at all', async (t) => {
      await using h = await contract.makeQueue();
      const ask = ref('dup', 1);
      await h.queue.push(ask);
      await h.queue.push(ask);

      let deliveries = 0;
      let active = 0;
      let maxActive = 0;
      const probe = new ClaimProbe(h.queue);
      await using _consumer = await probe.consume(
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await probe.claimed(t);
          active--;
          deliveries++;
        },
        { ...unobserved, concurrency: 4 },
      );

      await waitFor(t, () => deliveries >= 1, 'turn delivered at least once');
      await waitForAsync(
        async () => (await h.queue.getTurnActivity(ask)) === 'idle',
        'no copy of the turn is left',
        t.signal,
      );
      await probe.claimed(t);
      // At-least-once: an implementation may dedup (1) or redeliver (2),
      // but never lose the turn, exceed the duplicate count, or interleave.
      assert.ok(deliveries >= 1, `deliveries: ${deliveries}`);
      assert.ok(deliveries <= 2, `deliveries: ${deliveries}`);
      assert.equal(maxActive, 1, 'duplicates never run concurrently');
    });

    test('turns in one chat run strictly FIFO, one at a time', async (t) => {
      await using h = await contract.makeQueue();
      for (const n of [1, 2, 3]) await h.queue.push(ref('fifo', n));

      const events: string[] = [];
      const probe = new ClaimProbe(h.queue);
      await using _consumer = await probe.consume(
        async (turn) => {
          events.push(`start ${question(turn)}`);
          await probe.claimed(t);
          events.push(`end ${question(turn)}`);
        },
        { ...unobserved, concurrency: 4 },
      );

      await waitFor(t, () => events.length === 6, 'all three turns finished');
      assert.deepStrictEqual(events, [
        'start input-1',
        'end input-1',
        'start input-2',
        'end input-2',
        'start input-3',
        'end input-3',
      ]);
    });

    test('turns in different chats can overlap', async (t) => {
      await using h = await contract.makeQueue();
      const gate: PromiseWithResolvers<void> = Promise.withResolvers();
      const outcome: Record<string, string> = {};

      await h.queue.push(ref('over-a', 1));
      await h.queue.push(ref('over-b', 2));

      await using _consumer = await h.queue.consume(
        async (turn) => {
          if (turn.chatId === 'over-a') {
            outcome.a = await untilAborted(
              gate.promise.then(() => 'overlapped'),
              t.signal,
            );
          } else {
            gate.resolve();
            outcome.b = 'done';
          }
        },
        { ...unobserved, concurrency: 2 },
      );

      await waitFor(
        t,
        () => Boolean(outcome.a && outcome.b),
        'both chats done',
      );
      assert.equal(
        outcome.a,
        'overlapped',
        'chat A finished only after chat B started — cross-chat concurrency',
      );
    });

    test('one busy chat does not block a ready turn in another chat', async (t) => {
      await using h = await contract.makeQueue();
      const active = ref('busy-chat', 1);
      const blockedSuccessor = ref('busy-chat', 2);
      const independent = ref('independent-chat', 3);
      const releaseActive: PromiseWithResolvers<void> = Promise.withResolvers();
      const started: TurnRef[] = [];
      let successorsQueued = false;

      await h.queue.push(active);
      await using _consumer = await h.queue.consume(
        async (turn) => {
          started.push(turn);
          if (turn.streamId !== active.streamId) return;

          await h.queue.push(blockedSuccessor);
          await h.queue.push(independent);
          successorsQueued = true;
          await releaseActive.promise;
        },
        { ...unobserved, concurrency: 4 },
      );

      try {
        await waitFor(t, () => successorsQueued, 'successors are queued');
        await waitFor(
          t,
          () => started.some((turn) => turn.streamId === independent.streamId),
          'ready turn in the independent chat',
        );
        assert.deepStrictEqual(
          started.map((turn) => turn.streamId),
          [active.streamId, independent.streamId],
        );
      } finally {
        releaseActive.resolve();
      }
    });

    test('caps active handlers at the consume concurrency', async (t) => {
      await using h = await contract.makeQueue();
      for (const n of [1, 2, 3, 4, 5, 6]) {
        await h.queue.push(ref(`cap-${n}`, n));
      }

      let done = 0;
      let active = 0;
      let maxActive = 0;
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      await using _consumer = await h.queue.consume(
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await release.promise;
          active--;
          done++;
        },
        { ...unobserved, concurrency: 2 },
      );

      try {
        await waitFor(t, () => active >= 2, 'both handlers active');
        await deliveredLater(h.boss, 1, t.signal);
      } finally {
        release.resolve();
      }
      await waitFor(t, () => done === 6, 'all six chats processed');
      assert.ok(
        maxActive <= 2,
        `never more than the configured concurrency (saw ${maxActive})`,
      );
    });

    test('a crashing handler surfaces exactly once via onOrphaned, then the chat unblocks', async (t) => {
      await using h = await contract.makeQueue();
      const boom = ref('crash', 1);
      const next = ref('crash', 2);
      await h.queue.push(boom);
      await h.queue.push(next);

      const invocations: string[] = [];
      const orphans: Array<{ streamId: string; error: string }> = [];
      await using _consumer = await h.queue.consume(
        async (turn) => {
          invocations.push(question(turn));
          if (turn.streamId === boom.streamId) throw new Error('kaput');
        },
        {
          onSettled: async () => {},
          onOrphaned: async (turn, error) => {
            orphans.push({ streamId: turn.streamId, error });
          },
        },
      );

      await waitFor(
        t,
        () => invocations.includes(question(next)) && orphans.length === 1,
        'orphan reported and chat unblocked',
      );
      await deliveredLater(h.boss, 1, t.signal);
      assert.deepStrictEqual(
        invocations,
        [question(boom), question(next)],
        'crashed turn ran exactly once (no retry), successor ran after it',
      );
      assert.equal(orphans.length, 1, 'orphan surfaced exactly once');
      assert.equal(orphans[0].streamId, boom.streamId);
      assert.match(orphans[0].error, /kaput/);
    });

    test('an orphan callback failure cannot keep the next same-chat turn blocked', async (t) => {
      await using h = await contract.makeQueue();
      const boom = ref('orphan-callback-failure', 1);
      const next = ref('orphan-callback-failure', 2);
      await h.queue.push(boom);
      await h.queue.push(next);

      const invocations: string[] = [];
      let orphanAttempts = 0;
      await using _consumer = await h.queue.consume(
        async (turn) => {
          invocations.push(question(turn));
          if (turn.streamId === boom.streamId) throw new Error('kaput');
        },
        {
          onSettled: async () => {},
          onOrphaned: async () => {
            orphanAttempts++;
            throw new Error('projection unavailable');
          },
        },
      );

      await waitFor(
        t,
        () => invocations.includes(question(next)),
        'source acknowledgement unblocks the successor despite callback failure',
      );
      assert.ok(orphanAttempts >= 1);
      assert.deepStrictEqual(invocations, [question(boom), question(next)]);
    });

    test('a parked turn is not redelivered until resumeParked; revival preserves order', async (t) => {
      await using h = await contract.makeQueue();
      let gateOpen = false;
      const parked: string[] = [];
      const ran: string[] = [];
      const settled: string[] = [];
      const probe = new ClaimProbe(h.queue);
      await using _consumer = await probe.consume(
        async (turn, context) => {
          if (turn.kind !== 'message') return;
          if (!gateOpen) {
            parked.push(question(turn));
            await context.park();
            return;
          }
          ran.push(question(turn));
        },
        {
          ...unobserved,
          concurrency: 2,
          onSettled: async (turn) => {
            settled.push(question(turn));
          },
        },
      );

      await h.queue.push(ref('gated', 1));
      await h.queue.push(ref('gated', 2));
      await waitFor(t, () => parked.length === 2, 'both turns parked');
      await probe.claimed(t);
      assert.deepStrictEqual(
        parked,
        ['input-1', 'input-2'],
        'parked once each — no redelivery',
      );
      assert.deepStrictEqual(ran, [], 'nothing executed while parked');
      assert.deepStrictEqual(settled, [], 'a parked delivery does not settle');

      gateOpen = true;
      await probe.claimed(t);
      assert.deepStrictEqual(ran, [], 'opening the gate alone revives nothing');

      await h.queue.resumeParked('gated');
      await waitFor(t, () => settled.length === 2, 'revived turns settle');
      assert.deepStrictEqual(
        { ran, settled },
        { ran: ['input-1', 'input-2'], settled: ['input-1', 'input-2'] },
        'original FIFO order preserved',
      );
    });

    test('a recovery outranks revived parked turns of its chat', async (t) => {
      await using h = await contract.makeQueue();
      const ran: string[] = [];

      let parkCount = 0;
      const gatekeeper = await h.queue.consume(async (_turn, context) => {
        parkCount++;
        await context.park();
      }, unobserved);
      await h.queue.push(ref('ranked', 1));
      await waitFor(t, () => parkCount === 1, 'turn parked');
      await gatekeeper[Symbol.asyncDispose]();

      await h.queue.push(recoveryRef('ranked'));
      await h.queue.resumeParked('ranked');

      await using _consumer = await h.queue.consume(async (turn) => {
        ran.push(turn.kind);
      }, unobserved);

      await waitFor(t, () => ran.length === 2, 'both delivered');
      assert.deepStrictEqual(
        ran,
        ['recovery', 'message'],
        'recovery runs before the revived (older created_on) parked turn',
      );
    });

    test('cancelling a queued recovery releases the parked turns that waited for it', async (t) => {
      await using h = await contract.makeQueue();
      const parkedTurn = ref('withdrawn-recovery', 1);
      const recovery = recoveryRef('withdrawn-recovery');
      const ran: TurnRef[] = [];

      let parkCount = 0;
      const gatekeeper = await h.queue.consume(async (_turn, context) => {
        parkCount++;
        await context.park();
      }, unobserved);
      await h.queue.push(parkedTurn);
      await waitFor(t, () => parkCount === 1, 'turn parked');
      await gatekeeper[Symbol.asyncDispose]();

      await h.queue.push(recovery);
      await h.queue.resumeParked(parkedTurn.chatId);
      await h.queue.cancel(recovery.streamId);

      await using _consumer = await h.queue.consume(async (turn) => {
        ran.push(turn);
      }, unobserved);

      await waitFor(
        t,
        () => ran.length === 1,
        'the parked turn is delivered after its recovery is cancelled',
      );
      assert.deepStrictEqual(ran, [parkedTurn]);
    });

    test('cancelling a queued user turn leaves the chat parked turns parked', async (t) => {
      await using h = await contract.makeQueue();
      const parkedTurn = ref('cancelled-user-turn', 1);
      const queuedUserTurn = ref('cancelled-user-turn', 2);
      const ran: TurnRef[] = [];

      let parkCount = 0;
      const gatekeeper = await h.queue.consume(async (_turn, context) => {
        parkCount++;
        await context.park();
      }, unobserved);
      await h.queue.push(parkedTurn);
      await waitFor(t, () => parkCount === 1, 'turn parked');
      await gatekeeper[Symbol.asyncDispose]();

      await h.queue.push(queuedUserTurn);
      await h.queue.cancel(queuedUserTurn.streamId);

      const probe = new ClaimProbe(h.queue);
      await using _consumer = await probe.consume(async (turn) => {
        ran.push(turn);
      }, unobserved);

      await probe.claimed(t);
      assert.deepStrictEqual(ran, [], 'the parked turn waits for resumeParked');

      await h.queue.resumeParked(parkedTurn.chatId);
      await waitFor(t, () => ran.length === 1, 'the parked turn is revived');
      assert.deepStrictEqual(ran, [parkedTurn]);
    });

    test('a recovery a worker claimed before its cancel releases the parked turns when it settles', async (t) => {
      await using h = await contract.makeQueue();
      const parkedTurn = ref('claimed-recovery', 1);
      const recovery = recoveryRef('claimed-recovery');
      const ran: string[] = [];

      let parkCount = 0;
      const gatekeeper = await h.queue.consume(async (_turn, context) => {
        parkCount++;
        await context.park();
      }, unobserved);
      await h.queue.push(parkedTurn);
      await waitFor(t, () => parkCount === 1, 'turn parked');
      await gatekeeper[Symbol.asyncDispose]();

      await h.queue.push(recovery);
      const started: PromiseWithResolvers<void> = Promise.withResolvers();
      const release: PromiseWithResolvers<void> = Promise.withResolvers();
      const probe = new ClaimProbe(h.queue);
      await using _consumer = await probe.consume(
        async (turn) => {
          ran.push(turn.streamId);
          if (turn.streamId !== recovery.streamId) return;
          started.resolve();
          await release.promise;
        },
        { ...unobserved, concurrency: 2 },
      );

      try {
        await untilAborted(started.promise, t.signal);
        await h.queue.cancel(recovery.streamId);
        await probe.claimed(t);
        assert.deepStrictEqual(
          ran,
          [recovery.streamId],
          'the parked turn waits while the recovery is active',
        );

        release.resolve();
        await waitFor(t, () => ran.length === 2, 'the parked turn is revived');
        assert.deepStrictEqual(ran, [recovery.streamId, parkedTurn.streamId]);
      } finally {
        release.resolve();
      }
    });

    test('settlement releases FIFO ownership before follow-up reconciliation', async (t) => {
      await using h = await contract.makeQueue();
      const first = ref('settlement', 1);
      const second = ref('settlement', 2);
      const settled: string[] = [];

      await h.queue.push(first);
      await h.queue.push(second);
      await using _consumer = await h.queue.consume(async () => {}, {
        ...unobserved,
        onSettled: async (turn) => {
          settled.push(turn.streamId);
          assert.notEqual(
            await h.queue.getTurnActivity(turn),
            'running',
            'the completed job no longer owns the conversation',
          );
        },
      });

      await waitFor(t, () => settled.length === 2, 'both turns settle');
      assert.deepStrictEqual(settled, [first.streamId, second.streamId]);
    });

    test('a completed turn whose settle rejects is reported as a warning naming it, never as an orphan', async (t) => {
      await using h = await contract.makeQueue();
      // Both suites run in this process, and each one hears the warnings of the
      // other: a chat of its own tells them apart.
      const chatId = `settle-rejects-${crypto.randomUUID()}`;
      const done = ref(chatId, 1);
      const next = ref(chatId, 2);
      const orphans: string[] = [];
      const settled: string[] = [];
      const warnings: object[] = [];
      const record = (warning: Error) => {
        if (
          warning.name === 'TurnSettleWarning' &&
          'detail' in warning &&
          typeof warning.detail === 'string' &&
          warning.detail.endsWith(`chat: ${chatId}`)
        ) {
          warnings.push(
            Object.assign({}, warning, { message: warning.message }),
          );
        }
      };
      process.on('warning', record);
      try {
        await h.queue.push(done);
        await h.queue.push(next);
        await using _consumer = await h.queue.consume(async () => {}, {
          onOrphaned: async (turn) => {
            orphans.push(turn.streamId);
          },
          onSettled: async (turn) => {
            settled.push(turn.streamId);
            if (turn.streamId === done.streamId) {
              throw new Error('follow-up failed');
            }
          },
        });

        await waitFor(t, () => settled.length === 2, 'both turns settle');
        await deliveredLater(h.boss, 1, t.signal);
        assert.deepStrictEqual(
          { orphans, settled, warnings },
          {
            orphans: [],
            settled: [done.streamId, next.streamId],
            warnings: [
              {
                name: 'TurnSettleWarning',
                code: 'DEEPAGENTS_ZUKHRUF_TURN_SETTLE_FAILED',
                detail: `turn: ${done.streamId}, chat: ${chatId}`,
                message:
                  'Settling a turn failed, and its job is released all the same: follow-up failed',
              },
            ],
          },
        );
      } finally {
        process.off('warning', record);
      }
    });

    test('an orphan settles once, after its dead-letter job completes, and a settle rejection never reconciles it again', async (t) => {
      await using h = await contract.makeQueue();
      // Both suites run in this process, and each one hears the warnings of the
      // other: a chat of its own tells them apart.
      const chatId = `orphan-settles-${crypto.randomUUID()}`;
      const boom = ref(chatId, 1);
      const orphans: string[] = [];
      const deadLetterStates: (string | undefined)[] = [];
      const warnings: object[] = [];
      const record = (warning: Error) => {
        if (
          warning.name === 'TurnSettleWarning' &&
          'detail' in warning &&
          typeof warning.detail === 'string' &&
          warning.detail.endsWith(`chat: ${chatId}`)
        ) {
          warnings.push(
            Object.assign({}, warning, { message: warning.message }),
          );
        }
      };
      process.on('warning', record);
      try {
        await h.queue.push(boom);
        await using _consumer = await h.queue.consume(
          async () => {
            throw new Error('kaput');
          },
          {
            onOrphaned: async (turn) => {
              orphans.push(turn.streamId);
            },
            onSettled: async () => {
              const deadLetter = (
                await h.boss.findJobs(h.queue.deadLetterQueue, {
                  data: { streamId: boom.streamId },
                })
              ).at(0);
              deadLetterStates.push(deadLetter?.state);
              throw new Error('follow-up failed');
            },
          },
        );

        await waitFor(
          t,
          () => deadLetterStates.length >= 1 && warnings.length >= 1,
          'the orphan is settled and its settle rejection is warned',
        );
        // Give a retry of the dead-letter job time to reconcile it again.
        await deliveredLater(h.boss, 2, t.signal);
        assert.deepStrictEqual(
          { orphans, deadLetterStates, warnings },
          {
            orphans: [boom.streamId],
            deadLetterStates: ['completed'],
            warnings: [
              {
                name: 'TurnSettleWarning',
                code: 'DEEPAGENTS_ZUKHRUF_TURN_SETTLE_FAILED',
                detail: `turn: ${boom.streamId}, chat: ${chatId}`,
                message:
                  'Settling a turn failed, and its job is released all the same: follow-up failed',
              },
            ],
          },
        );
      } finally {
        process.off('warning', record);
      }
    });

    test('disposal stops new claims and waits for the active handler to exit', async (t) => {
      await using h = await contract.makeQueue();
      const active = ref('dispose-active', 1);
      const queued = ref('dispose-queued', 1);
      const activeStarted: PromiseWithResolvers<void> = Promise.withResolvers();
      const releaseActive: PromiseWithResolvers<void> = Promise.withResolvers();
      const seen: string[] = [];
      let disposing: Promise<void> | undefined;
      let replacement: AsyncDisposable | undefined;

      try {
        await h.queue.push(active);
        const consumer = await h.queue.consume(async (turn) => {
          seen.push(turn.streamId);
          activeStarted.resolve();
          await releaseActive.promise;
        }, unobserved);
        await untilAborted(activeStarted.promise, t.signal);
        await h.queue.push(queued);

        const disposal = Promise.resolve(consumer[Symbol.asyncDispose]());
        let whileActive: 'active' | 'disposed' = 'active';
        disposing = disposal.then(() => {
          whileActive = 'disposed';
        });
        await deliveredLater(h.boss, 1, t.signal);
        assert.equal(
          whileActive,
          'active',
          'disposal waits while the handler runs',
        );
        assert.deepStrictEqual(
          seen,
          [active.streamId],
          'the stopping consumer does not claim queued work',
        );
        assert.equal(
          await h.queue.getTurnActivity(active),
          'running',
          'the active handler keeps its claim until it exits',
        );

        releaseActive.resolve();
        await untilAborted(disposal, t.signal);

        replacement = await h.queue.consume(async (turn) => {
          seen.push(turn.streamId);
        }, unobserved);
        await waitFor(
          t,
          () => seen.length === 2,
          'replacement consumes queued turn',
        );
        assert.deepStrictEqual(seen, [active.streamId, queued.streamId]);
      } finally {
        releaseActive.resolve();
        await disposing;
        await replacement?.[Symbol.asyncDispose]();
      }
    });

    test('disposal stops delivery; a later consumer picks up the backlog', async (t) => {
      await using h = await contract.makeQueue();
      let executions = 0;
      const consumer = await h.queue.consume(async () => {
        executions++;
      }, unobserved);
      await consumer[Symbol.asyncDispose]();

      await h.queue.push(ref('backlog', 1));
      await deliveredLater(h.boss, 2, t.signal);
      assert.equal(executions, 0, 'disposed consumer receives nothing');

      await using _revived = await h.queue.consume(async () => {
        executions++;
      }, unobserved);
      await waitFor(
        t,
        () => executions === 1,
        'new consumer drains the backlog',
      );
    });
  }),
);

/** One worker process: its own PgBoss and pool on the shared database; disposal is its shutdown. */
async function agentProcess(
  database: Awaited<ReturnType<typeof testPostgres.database>>,
  agent: AgentDeclaration,
): Promise<AgentHost> {
  return new AgentRuntime(agent).initialize(
    defineStack(async (resources) => {
      // pg-boss gives up a connect after 10 s of its own, and a loaded shared
      // server can take longer to accept one: like the pool's, its connects
      // wait until the test's limit.
      const boss = new PgBoss({
        connectionString: database.connectionString,
        connectionTimeoutMillis: 0,
      });
      boss.on('error', () => {});
      await boss.start();
      resources.defer(() => boss.stop({ graceful: false }));
      return {
        storage: resources.use(
          openPostgresStorage({
            pool: database.pool(),
            boss,
            queue: { pollingIntervalSeconds: 0.5 },
          }),
        ),
        clock: globalThis,
      };
    }),
  );
}

suite('PgBossTurnQueue real PostgreSQL scheduler regressions', () => {
  test('an approval continuation queued across worker restarts runs before the later ask', async (t) => {
    await using database = await testPostgres.database();
    const calls: string[] = [];
    let toolRuns = 0;
    const agent: AgentDeclaration = {
      name: 'approval-restart',
      sandbox: buildSandbox(),
      instructions: [],
      toolApproval: { sendEmail: 'user-approval' },
      tools: {
        sendEmail: defineTool({
          description: 'Send an email',
          inputSchema: z.object({ to: z.string() }),
          execute: async ({ to }) => {
            toolRuns++;
            return `sent:${to}`;
          },
        }),
      },
      model: new MockLanguageModelV4({
        doStream: async ({ prompt }) => {
          const text =
            prompt
              .flatMap((message) => (message.role === 'user' ? [message] : []))
              .at(-1)
              ?.content.flatMap((part) =>
                part.type === 'text' ? [part.text] : [],
              )
              .join('') ?? '';
          calls.push(text);
          if (text !== 'send it') return textResult(`reply:${text}`);
          if (calls.filter((call) => call === text).length === 1) {
            return toolCallResult({
              toolCallId: 'send-1',
              toolName: 'sendEmail',
              input: JSON.stringify({ to: 'a@b.c' }),
            });
          }
          return textResult(
            JSON.stringify(prompt).includes('sent:a@b.c')
              ? 'done:send it'
              : 'denied:send it',
          );
        },
      }),
    };
    const conversation = { chatId: 'approval-restart', userId: 'u1' };

    const first = await agentProcess(database, agent);
    let ask: Awaited<ReturnType<AgentHost['enqueue']>>;
    let paused: UIMessage | undefined;
    try {
      await using _worker = await first.work();
      ask = await first.enqueue(
        conversation,
        userTurn(crypto.randomUUID(), 'send it'),
      );
      await Array.fromAsync(ask.stream);
      paused = (await first.observe(conversation).engine.getMessages()).at(-1);
    } finally {
      await first[Symbol.asyncDispose]();
    }
    assert.strictEqual(paused?.role, 'assistant');
    assert.deepStrictEqual(
      paused.parts.filter(isToolUIPart).map((part) => part.state),
      ['approval-requested'],
    );
    assert.equal(toolRuns, 0);

    const workerless = await agentProcess(database, agent);
    let later: Awaited<ReturnType<AgentHost['enqueue']>>;
    try {
      await workerless.enqueue(conversation, {
        message: {
          ...paused,
          role: 'assistant',
          parts: paused.parts.map((part) =>
            isToolUIPart(part) && part.state === 'approval-requested'
              ? {
                  ...part,
                  state: 'approval-responded',
                  approval: { ...part.approval, approved: true },
                }
              : part,
          ),
        },
        trigger: 'submit-message',
      });
      later = await workerless.enqueue(
        conversation,
        userTurn(crypto.randomUUID(), 'after approval'),
      );
    } finally {
      await workerless[Symbol.asyncDispose]();
    }

    await using restarted = await agentProcess(database, agent);
    await using _worker = await restarted.work();
    await pollFor(
      async () =>
        assert.equal(
          (await restarted.observe(conversation).status(later.id))?.status,
          'completed',
        ),
      { signal: t.signal, interval: 100 },
    );

    assert.deepStrictEqual(calls, ['send it', 'send it', 'after approval']);
    assert.equal(toolRuns, 1);
    assert.equal(
      (await restarted.observe(conversation).status(ask.id))?.status,
      'completed',
    );
    assert.deepStrictEqual(
      (await restarted.observe(conversation).engine.getMessages())
        .filter((message) => message.role === 'assistant')
        .map((message) =>
          message.parts
            .filter(isTextUIPart)
            .map((part) => part.text)
            .join(''),
        ),
      ['done:send it', 'reply:after approval'],
    );
  });

  test('preserves each chat insertion order under concurrent consumption', async (t) => {
    await using h = await postgresQueueHarness();
    const chatIds = Array.from(
      { length: 8 },
      (_, index) => `fifo-regression-${index}`,
    );
    const turnNumbers = [1, 2, 3, 4, 5];
    const seen = new Map<string, string[]>(
      chatIds.map((chatId) => [chatId, []]),
    );

    for (const chatId of chatIds) {
      for (const turnNumber of turnNumbers) {
        await h.queue.push(ref(chatId, turnNumber));
      }
    }

    // The oldest turns are held, so the four free workers would claim a held
    // chat's next turn first if it were eligible.
    const heldChatIds = new Set(chatIds.slice(0, 4));
    const turnCount = chatIds.length * turnNumbers.length;
    const activities: string[] = [];
    await using _consumer = await h.queue.consume(
      async (turn) => {
        const chat = seen.get(turn.chatId);
        assert.ok(chat, `unexpected chat: ${turn.chatId}`);
        chat.push(question(turn));
        if (heldChatIds.has(turn.chatId) && question(turn) === 'input-1') {
          await deliveredLater(h.boss, 1, t.signal);
        }
        activities.push(await h.queue.getTurnActivity(turn));
      },
      { ...unobserved, concurrency: 8 },
    );

    await waitFor(
      t,
      () => activities.length === turnCount,
      'all real-Postgres FIFO regression turns',
    );
    assert.deepStrictEqual(
      activities,
      Array.from({ length: turnCount }, () => 'running'),
    );
    const expected = turnNumbers.map((number) => `input-${number}`);
    for (const chatId of chatIds) {
      assert.deepStrictEqual(seen.get(chatId), expected, chatId);
    }
  });

  test('preserves per-chat FIFO across independent consumer instances', async (t) => {
    await using h = await postgresQueueHarness();
    const peerBoss = new PgBoss({
      connectionString: h.connectionString,
      connectionTimeoutMillis: 0,
    });
    peerBoss.on('error', () => {});
    let firstConsumer: AsyncDisposable | undefined;
    let secondConsumer: AsyncDisposable | undefined;

    try {
      await peerBoss.start();
      const peerQueue = new PgBossTurnQueue(peerBoss, {
        pollingIntervalSeconds: 0.5,
      });
      await peerQueue.initialize();

      const chatIds = Array.from(
        { length: 8 },
        (_, index) => `multi-consumer-fifo-${index}`,
      );
      const turnNumbers = [1, 2, 3, 4, 5];
      const seen = new Map<string, string[]>(
        chatIds.map((chatId) => [chatId, []]),
      );
      const active = new Map(chatIds.map((chatId) => [chatId, 0]));
      const maxActive = new Map(chatIds.map((chatId) => [chatId, 0]));

      for (const chatId of chatIds) {
        for (const turnNumber of turnNumbers) {
          await h.queue.push(ref(chatId, turnNumber));
        }
      }

      // The oldest turns are held, so the four free workers would claim a held
      // chat's next turn first if it were eligible.
      const heldChatIds = new Set(chatIds.slice(0, 4));
      const turnCount = chatIds.length * turnNumbers.length;
      const activities: string[] = [];
      const handle = async (turn: TurnRef) => {
        const current = (active.get(turn.chatId) ?? 0) + 1;
        active.set(turn.chatId, current);
        maxActive.set(
          turn.chatId,
          Math.max(maxActive.get(turn.chatId) ?? 0, current),
        );
        try {
          const chat = seen.get(turn.chatId);
          assert.ok(chat, `unexpected chat: ${turn.chatId}`);
          chat.push(question(turn));
          if (heldChatIds.has(turn.chatId) && question(turn) === 'input-1') {
            await deliveredLater(h.boss, 1, t.signal);
          }
          activities.push(await h.queue.getTurnActivity(turn));
        } finally {
          active.set(turn.chatId, current - 1);
        }
      };

      firstConsumer = await h.queue.consume(handle, {
        ...unobserved,
        concurrency: 4,
      });
      secondConsumer = await peerQueue.consume(handle, {
        ...unobserved,
        concurrency: 4,
      });

      await waitFor(
        t,
        () => activities.length === turnCount,
        'all turns consumed across both PgBoss instances',
      );
      assert.deepStrictEqual(
        activities,
        Array.from({ length: turnCount }, () => 'running'),
      );
      const expected = turnNumbers.map((number) => `input-${number}`);
      for (const chatId of chatIds) {
        assert.deepStrictEqual(seen.get(chatId), expected, chatId);
        assert.equal(
          maxActive.get(chatId),
          1,
          `${chatId} never overlaps across consumer instances`,
        );
      }
    } finally {
      await firstConsumer?.[Symbol.asyncDispose]();
      await secondConsumer?.[Symbol.asyncDispose]();
      await peerBoss.stop({ graceful: false });
    }
  });

  test('isolates a handler failure from another active chat', async (t) => {
    await using h = await postgresQueueHarness();
    const failing = ref('failure-isolation-a', 1);
    const healthy = ref('failure-isolation-b', 1);
    const failingStarted: PromiseWithResolvers<void> = Promise.withResolvers();
    const healthyStarted: PromiseWithResolvers<void> = Promise.withResolvers();
    const releaseHealthy: PromiseWithResolvers<void> = Promise.withResolvers();
    const completed: string[] = [];
    const orphaned: string[] = [];

    await h.queue.push(failing);
    await h.queue.push(healthy);
    await using _consumer = await h.queue.consume(
      async (turn) => {
        if (turn.streamId === failing.streamId) {
          failingStarted.resolve();
          await healthyStarted.promise;
          throw new Error('isolated failure');
        }

        healthyStarted.resolve();
        await failingStarted.promise;
        await releaseHealthy.promise;
        completed.push(turn.streamId);
      },
      {
        concurrency: 2,
        onSettled: async () => {},
        onOrphaned: async (turn) => {
          orphaned.push(turn.streamId);
        },
      },
    );

    try {
      await Promise.all([failingStarted.promise, healthyStarted.promise]);
      releaseHealthy.resolve();
      await waitFor(
        t,
        () => completed.length === 1 && orphaned.length === 1,
        'healthy completion and isolated orphan reconciliation',
      );
      assert.deepStrictEqual(completed, [healthy.streamId]);
      assert.deepStrictEqual(orphaned, [failing.streamId]);
    } finally {
      releaseHealthy.resolve();
    }
  });

  test('heartbeats every concurrently active handler', async (t) => {
    // On the host's clock, a process that stalls until its last heartbeat is
    // older than the window is a dead worker to pg-boss, and rightly so. Here
    // time moves only while pg-boss has no statement in flight, so each
    // heartbeat that is due lands.
    const clock = new TestClock();
    await using h = await postgresQueueHarness({
      boss: { clock, monitorIntervalSeconds: 2, superviseIntervalSeconds: 2 },
      // A worker takes the real time of a poll off its next delay, and with
      // none left it polls again at once and holds the clock: a long interval
      // keeps a slow poll within it.
      queue: { heartbeatSeconds: 10, pollingIntervalSeconds: 10 },
    });
    const turns = [ref('heartbeat-a', 1), ref('heartbeat-b', 1)];
    const release: PromiseWithResolvers<void> = Promise.withResolvers();
    const started = new Set<string>();
    const completed: string[] = [];
    const orphaned: string[] = [];

    for (const turn of turns) await h.queue.push(turn);
    await using _consumer = await h.queue.consume(
      async (turn) => {
        started.add(turn.streamId);
        await release.promise;
        completed.push(turn.streamId);
      },
      {
        concurrency: 2,
        onSettled: async () => {},
        onOrphaned: async (turn) => {
          orphaned.push(turn.streamId);
        },
      },
    );

    try {
      await waitForAsync(
        async () => {
          await clock.tick(1_000);
          return started.size === 2;
        },
        'both heartbeat turns active',
        t.signal,
      );
      const lastHeartbeats = async () => {
        const jobs = await h.boss.findJobs<TurnRef>(h.queue.queue);
        return new Map(
          jobs.map((job) => [job.data.streamId, Number(job.heartbeatOn)]),
        );
      };
      const before = await lastHeartbeats();
      // A handler with no heartbeat fails within 12 s, and the dead-letter
      // worker claims its orphan within one poll more.
      await clock.tick(25_000);
      assert.deepStrictEqual(
        orphaned,
        [],
        'live handlers never appear orphaned',
      );
      for (const turn of turns) {
        assert.equal(
          await h.queue.getTurnActivity(turn),
          'running',
          `${turn.chatId} remains active past the heartbeat deadline`,
        );
      }
      // pg-boss refreshes a heartbeat every half window, and the tick is five
      // of those: each job's last heartbeat moves by exactly the tick.
      assert.deepStrictEqual(
        await lastHeartbeats(),
        new Map(
          turns.map(({ streamId }) => [
            streamId,
            Number(before.get(streamId)) + 25_000,
          ]),
        ),
        'each live handler keeps its own job heartbeating',
      );

      release.resolve();
      await waitFor(
        t,
        () => completed.length === 2,
        'both live handlers finish',
      );
    } finally {
      release.resolve();
    }
  });
});

async function postgresQueueHarness(
  options: PostgresQueueHarnessOptions = {},
): Promise<PostgresQueueHarness> {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  // pg-boss gives up a connect after 10 s of its own, and a loaded shared
  // server can take longer to accept one: like the pool's, its connects wait
  // until the test's limit.
  const boss = new PgBoss({
    connectionString: database.connectionString,
    connectionTimeoutMillis: 0,
    ...options.boss,
  });
  resources.defer(() => boss.stop({ graceful: false }));
  boss.on('error', () => {});
  await boss.start();
  const queue = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    ...options.queue,
  });
  await queue.initialize();
  const owned = resources.move();
  return {
    connectionString: database.connectionString,
    queue,
    boss,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

async function pgliteQueueHarness(): Promise<TurnQueueHarness> {
  const pglite = new PGlite();
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  const queue = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  await queue.initialize();
  return {
    queue,
    boss,
    async [Symbol.asyncDispose]() {
      await boss.stop({ graceful: false });
      await pglite.close();
    },
  };
}

test('does not delete or overlap a turn claimed after the cancellation snapshot', async (t) => {
  const pglite = new PGlite();
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  const queue = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  await queue.initialize();

  const first = ref('interrupt-claim-race', 1);
  const second = ref('interrupt-claim-race', 2);
  await queue.push(first);
  await queue.push(second);

  const originalFindJobs = boss.findJobs.bind(boss);
  const snapshotTaken: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseSnapshot: PromiseWithResolvers<void> = Promise.withResolvers();
  const pauseSnapshot = t.mock.method(
    boss,
    'findJobs',
    async (name: string, options?: FindJobsOptions) => {
      const jobs = await originalFindJobs(name, options);
      const data = options?.data;
      if (
        data !== undefined &&
        'streamId' in data &&
        data.streamId === first.streamId
      ) {
        snapshotTaken.resolve();
        await releaseSnapshot.promise;
      }
      return jobs;
    },
  );

  const firstStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseFirst: PromiseWithResolvers<void> = Promise.withResolvers();
  const successorStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  let firstActive = true;
  let overlapped = false;
  const probe = new ClaimProbe(queue);
  let lateActiveSignalAborted = false;
  let worker: AsyncDisposable | undefined;
  let cancelling: Promise<void> | undefined;
  try {
    cancelling = queue.cancel(first.streamId);
    await untilAborted(snapshotTaken.promise, t.signal);
    worker = await probe.consume(
      async (turn, context) => {
        if (turn.streamId !== first.streamId) {
          overlapped ||= firstActive;
          successorStarted.resolve();
          return;
        }
        lateActiveSignalAborted = context.signal.aborted;
        context.signal.addEventListener(
          'abort',
          () => {
            lateActiveSignalAborted = true;
          },
          { once: true },
        );
        firstStarted.resolve();
        await releaseFirst.promise;
      },
      { ...unobserved, concurrency: 2 },
    );
    await untilAborted(firstStarted.promise, t.signal);
    releaseSnapshot.resolve();
    await untilAborted(cancelling, t.signal);

    await probe.claimed(t);
    firstActive = false;
    releaseFirst.resolve();
    assert.equal(
      lateActiveSignalAborted,
      true,
      'the post-mutation active scan signals a locally claimed handler',
    );
    assert.equal(
      overlapped,
      false,
      'a stale queued snapshot cannot delete the now-active FIFO owner',
    );
    await untilAborted(successorStarted.promise, t.signal);
    await waitForAsync(
      async () =>
        (await queue.getTurnActivity({
          chatId: first.chatId,
          userId: first.userId,
        })) === 'idle',
      'claimed turn and successor finish commit-driven cleanup',
      t.signal,
    );
  } finally {
    releaseSnapshot.resolve();
    releaseFirst.resolve();
    pauseSnapshot.mock.restore();
    await cancelling?.catch(() => undefined);
    await worker?.[Symbol.asyncDispose]();
    await boss.stop({ graceful: false });
    await pglite.close();
  }
});

test('delivers cancellation to a local handler registered after cancel returns', async (t) => {
  const pglite = new PGlite();
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  const queue = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  await queue.initialize();
  const first = ref('late-registration', 1);
  const second = ref('late-registration', 2);

  const originalWork = boss.work.bind(boss);
  const claimed: PromiseWithResolvers<void> = Promise.withResolvers();
  const registerHandler: PromiseWithResolvers<void> = Promise.withResolvers();
  // Mirrors the calls PgBossTurnQueue.consume makes: one batch handler per queue.
  const holdFirstClaim = t.mock.method(
    boss,
    'work',
    (name: string, options: WorkOptions, handler: WorkHandler<unknown>) =>
      originalWork(name, options, async (jobs) => {
        if (
          name === queue.queue &&
          queuedTurnSchema.safeParse(jobs[0]?.data).data?.streamId ===
            first.streamId
        ) {
          claimed.resolve();
          await registerHandler.promise;
        }
        await handler(jobs);
      }),
  );

  const firstStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseFirst: PromiseWithResolvers<void> = Promise.withResolvers();
  const successorStarted: PromiseWithResolvers<void> = Promise.withResolvers();
  let firstActive = true;
  let overlapped = false;
  const probe = new ClaimProbe(queue);
  let firstSignalAborted = false;
  let worker: AsyncDisposable | undefined;
  let otherWorker: AsyncDisposable | undefined;
  try {
    worker = await probe.consume(
      async (turn, context) => {
        if (turn.streamId !== first.streamId) {
          overlapped ||= firstActive;
          successorStarted.resolve();
          return;
        }
        firstSignalAborted = context.signal.aborted;
        firstStarted.resolve();
        await releaseFirst.promise;
      },
      { ...unobserved, concurrency: 2 },
    );
    await queue.push(first);
    await queue.push(second);
    await untilAborted(claimed.promise, t.signal);
    await queue.cancel(first.streamId);
    otherWorker = await queue.consume(async () => {}, unobserved);
    await otherWorker[Symbol.asyncDispose]();
    otherWorker = undefined;
    registerHandler.resolve();
    await untilAborted(firstStarted.promise, t.signal);
    assert.equal(
      firstSignalAborted,
      true,
      'the cancellation tombstone aborts a late local registration',
    );
    await probe.claimed(t);
    firstActive = false;
    releaseFirst.resolve();
    assert.equal(overlapped, false);
    await untilAborted(successorStarted.promise, t.signal);
    await waitForAsync(
      async () =>
        (await queue.getTurnActivity({
          chatId: first.chatId,
          userId: first.userId,
        })) === 'idle',
      'late-registration turn and successor clean up',
      t.signal,
    );
  } finally {
    registerHandler.resolve();
    releaseFirst.resolve();
    holdFirstClaim.mock.restore();
    await otherWorker?.[Symbol.asyncDispose]();
    await worker?.[Symbol.asyncDispose]();
    await boss.stop({ graceful: false });
    await pglite.close();
  }
});

test('a worker keeps a cancel intent only as long as the existing queue lets a job live, whatever its own expireInSeconds says', async (t) => {
  const pglite = new PGlite();
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  const running = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
    expireInSeconds: 1,
  });
  await running.initialize();
  const cancelling = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
    expireInSeconds: 3600,
  });
  await cancelling.initialize();
  const cancelled = ref('stale-cancel-intent', 1);
  const started: PromiseWithResolvers<void> = Promise.withResolvers();
  const release: PromiseWithResolvers<void> = Promise.withResolvers();
  const reopenedAborted = Promise.withResolvers<boolean>();
  let runningWorker: AsyncDisposable | undefined;
  let cancellingWorker: AsyncDisposable | undefined;
  try {
    runningWorker = await running.consume(async () => {
      started.resolve();
      await release.promise;
    }, unobserved);
    await running.push(cancelled);
    await untilAborted(started.promise, t.signal);
    await cancelling.cancel(cancelled.streamId);
    release.resolve();
    await waitForAsync(
      async () =>
        (await running.getTurnActivity({
          chatId: cancelled.chatId,
          userId: cancelled.userId,
        })) === 'idle',
      'the cancelled turn leaves the queue',
      t.signal,
    );
    await runningWorker[Symbol.asyncDispose]();
    runningWorker = undefined;
    await deliveredLater(boss, 2, t.signal);

    cancellingWorker = await cancelling.consume(async (_turn, context) => {
      reopenedAborted.resolve(context.signal.aborted);
    }, unobserved);
    await cancelling.push({ ...cancelled });

    assert.equal(
      await untilAborted(reopenedAborted.promise, t.signal),
      false,
      "the reopened turn runs: the intent ended with the queue's 1 s expiration",
    );
  } finally {
    release.resolve();
    await runningWorker?.[Symbol.asyncDispose]();
    await cancellingWorker?.[Symbol.asyncDispose]();
    await boss.stop({ graceful: false });
    await pglite.close();
  }
});

test('a consumer disposed while its claim is in flight hands the claimed turn to the next consumer', async (t) => {
  const pglite = new PGlite();
  const database = fromPglite(pglite);
  const claimInFlight: PromiseWithResolvers<void> = Promise.withResolvers();
  const releaseClaim: PromiseWithResolvers<void> = Promise.withResolvers();
  const claimDone: PromiseWithResolvers<void> = Promise.withResolvers();
  let claimHeld = false;
  const boss = new PgBoss({
    db: {
      // pg-boss claims from a key_strict_fifo queue with a strict_fifo_heads CTE.
      // Holding the first claim lets a push commit before the claim reads.
      executeSql: async (text, values) => {
        if (claimHeld || !text.includes('strict_fifo_heads')) {
          return database.executeSql(text, values);
        }
        claimHeld = true;
        claimInFlight.resolve();
        await releaseClaim.promise;
        try {
          return await database.executeSql(text, values);
        } finally {
          claimDone.resolve();
        }
      },
    },
    backend: 'pglite',
  });
  boss.on('error', () => {});
  await boss.start();
  const queue = new PgBossTurnQueue(boss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  });
  await queue.initialize();
  let disposedRuns = 0;
  let nextRuns = 0;
  let next: AsyncDisposable | undefined;
  try {
    const disposed = await queue.consume(async () => {
      disposedRuns++;
    }, unobserved);
    await claimInFlight.promise;
    const disposing = Promise.resolve(disposed[Symbol.asyncDispose]());
    await queue.push(ref('claim-after-dispose', 1));
    releaseClaim.resolve();
    await claimDone.promise;
    await untilAborted(disposing, t.signal);

    next = await queue.consume(async () => {
      nextRuns++;
    }, unobserved);
    await waitFor(
      t,
      () => disposedRuns + nextRuns === 1,
      'the pushed turn runs once',
    );
    assert.equal(disposedRuns, 0, 'a disposed consumer runs nothing');
    assert.equal(nextRuns, 1);
  } finally {
    releaseClaim.resolve();
    await next?.[Symbol.asyncDispose]();
    await boss.stop({ graceful: false });
    await pglite.close();
  }
});

test('fails fast when a custom-adapter schema is omitted and accepts it explicitly', async (t) => {
  const pglite = new PGlite();
  const schema = 'custom_pgboss';
  const decoyBoss = new PgBoss({
    db: fromPglite(pglite),
    backend: 'pglite',
  });
  decoyBoss.on('error', () => {});
  await decoyBoss.start();
  await new PgBossTurnQueue(decoyBoss, {
    pollingIntervalSeconds: 0.5,
    schema: 'pgboss',
  }).initialize();
  await decoyBoss.stop({ graceful: false });

  const boss = new PgBoss({
    db: fromPglite(pglite),
    backend: 'pglite',
    schema,
  });
  boss.on('error', () => {});
  await boss.start();
  try {
    const refused = new PgBossTurnQueue(boss, {
      expireInSeconds: Number.POSITIVE_INFINITY,
      pollingIntervalSeconds: 0.5,
      schema,
    });
    await assert.rejects(refused.initialize(), /expiration cannot exceed/);
    assert.equal(
      await boss.getQueue('zukhruf-turns'),
      null,
      'a refused expiration never creates the turn queue',
    );
    assert.throws(
      () => new PgBossTurnQueue(boss, { pollingIntervalSeconds: 0.5 }),
      /pass the PgBoss schema in options\.schema/,
    );

    const originalCreateQueue = boss.createQueue.bind(boss);
    const createdQueues: string[] = [];
    const recordCreatedQueues = t.mock.method(
      boss,
      'createQueue',
      async (name: string, options?: Omit<Queue, 'name'>) => {
        createdQueues.push(name);
        return originalCreateQueue(name, options);
      },
    );
    let queue: PgBossTurnQueue;
    try {
      queue = new PgBossTurnQueue(boss, {
        pollingIntervalSeconds: 0.5,
        schema,
      });
      await queue.initialize();
    } finally {
      recordCreatedQueues.mock.restore();
    }
    // The rejected call above created the dead-letter queue before pg-boss refused its expiration.
    assert.deepStrictEqual(createdQueues, [queue.queue]);
    const queued = ref('custom-schema', 1);
    await queue.push(queued);
    await queue.cancel(queued.streamId);
    assert.equal(
      await queue.getCurrentTurn({
        chatId: queued.chatId,
        userId: queued.userId,
      }),
      undefined,
    );
  } finally {
    await boss.stop({ graceful: false });
    await pglite.close();
  }
});
