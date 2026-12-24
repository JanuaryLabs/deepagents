import { PGlite } from '@electric-sql/pglite';
import { untilAborted } from '@zukhruf/async';
import { suite, test } from '@zukhruf/parameterized-test';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { type Db, PgBoss, fromPglite } from 'pg-boss';

import {
  type ConversationStatusChangeHint,
  type ConversationStatusChangeSource,
  PgBossConversationStatusChangeSource,
} from '@deepagents/agent';
import type { ConversationId } from '@deepagents/sessions';

const testPostgres = new Postgres({ environment: process.env });

interface ChangeSourceHarness extends AsyncDisposable {
  /** Two pg-boss instances over one database: the subscriber and the notifier. */
  subscriber: ConversationStatusChangeSource;
  notifier: ConversationStatusChangeSource;
  /** Raises an arbitrary payload on the source's channel, bypassing `notify`. */
  raw(payload: string): Promise<void>;
}

const CHANNEL = 'zukhruf_status_contract';

async function pgliteHarness(): Promise<ChangeSourceHarness> {
  const pglite = new PGlite();
  const boss = new PgBoss({ db: fromPglite(pglite), backend: 'pglite' });
  boss.on('error', () => {});
  await boss.start();
  const source = new PgBossConversationStatusChangeSource(boss, {
    channel: CHANNEL,
  });
  return {
    subscriber: source,
    notifier: source,
    raw: async (payload) => {
      await pglite.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]);
    },
    async [Symbol.asyncDispose]() {
      await boss.stop({ graceful: false });
      await pglite.close();
    },
  };
}

async function postgresHarness(): Promise<ChangeSourceHarness> {
  await using resources = new AsyncDisposableStack();
  const database = resources.use(await testPostgres.database());
  const listening = new PgBoss({ connectionString: database.connectionString });
  resources.defer(() => listening.stop({ graceful: false }));
  const notifying = new PgBoss({ connectionString: database.connectionString });
  resources.defer(() => notifying.stop({ graceful: false }));
  listening.on('error', () => {});
  notifying.on('error', () => {});
  await listening.start();
  await notifying.start();
  const subscriber = new PgBossConversationStatusChangeSource(listening, {
    channel: CHANNEL,
  });
  const notifier = new PgBossConversationStatusChangeSource(notifying, {
    channel: CHANNEL,
  });
  const owned = resources.move();
  return {
    subscriber,
    notifier,
    raw: async (payload) => {
      await notifying
        .getDb()
        .executeSql('SELECT pg_notify($1, $2)', [CHANNEL, payload]);
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

async function collect(
  source: ConversationStatusChangeSource,
  signal: AbortSignal,
): Promise<{ hints: ConversationStatusChangeHint[]; done: Promise<void> }> {
  const events: ConversationStatusChangeHint[] = [];
  const subscription = await source.subscribe(signal);
  const done = (async () => {
    try {
      for await (const event of subscription) {
        events.push(event);
      }
    } catch (error) {
      if (!(Error.isError(error) && error.name === 'AbortError')) {
        throw error;
      }
    }
  })();
  return { hints: events, done };
}

async function waitForHints(
  t: TestContext,
  hints: ConversationStatusChangeHint[],
  expected: ConversationId[],
): Promise<void> {
  await waitFor(
    () =>
      assert.deepStrictEqual(
        hints,
        expected.map((conversation) => ({ type: 'change', conversation })),
      ),
    { interval: 20, signal: t.signal },
  );
}

const contracts = [
  { name: 'pglite', makeHarness: pgliteHarness },
  { name: 'postgres', makeHarness: postgresHarness },
];

void suite.each(contracts, (contract) =>
  suite(`ConversationStatusChangeSource contract — ${contract.name}`, () => {
    test('a hint raised through one pg-boss instance reaches a subscriber on another', async (t) => {
      await using h = await contract.makeHarness();
      const abort = new AbortController();
      const { hints, done } = await collect(h.subscriber, abort.signal);
      try {
        await h.notifier.notify({ chatId: 'chat-a', userId: 'u1' });
        await h.notifier.notify({ chatId: 'chat-b', userId: 'u2' });
        await waitForHints(t, hints, [
          { chatId: 'chat-a', userId: 'u1' },
          { chatId: 'chat-b', userId: 'u2' },
        ]);
      } finally {
        abort.abort();
        await untilAborted(done, t.signal);
      }
    });

    test('payloads that are not conversation hints are ignored', async (t) => {
      await using h = await contract.makeHarness();
      const abort = new AbortController();
      const { hints, done } = await collect(h.subscriber, abort.signal);
      try {
        await h.raw('not json');
        await h.raw(JSON.stringify({ chatId: 'missing-user' }));
        await h.notifier.notify({ chatId: 'chat-c', userId: 'u3' });
        await waitForHints(t, hints, [{ chatId: 'chat-c', userId: 'u3' }]);
      } finally {
        abort.abort();
        await untilAborted(done, t.signal);
      }
    });

    test('an aborted subscription receives nothing further', async (t) => {
      await using h = await contract.makeHarness();
      const abort = new AbortController();
      const { hints, done } = await collect(h.subscriber, abort.signal);
      abort.abort();
      await untilAborted(done, t.signal);
      const seen = hints.length;

      const witnessAbort = new AbortController();
      const witness = await collect(h.subscriber, witnessAbort.signal);
      try {
        await h.notifier.notify({ chatId: 'after-abort', userId: 'u1' });
        await waitForHints(t, witness.hints, [
          { chatId: 'after-abort', userId: 'u1' },
        ]);
        assert.equal(hints.length, seen);
      } finally {
        witnessAbort.abort();
        await untilAborted(witness.done, t.signal);
      }
    });
  }),
);

test('a pg-boss database without LISTEN support is rejected at subscribe time', async () => {
  const pglite = new PGlite();
  const boss = new PgBoss({
    db: fromPglite({
      query: (query, params) => pglite.query(query, params),
      exec: (query) => pglite.exec(query),
    }),
    backend: 'pglite',
  });
  boss.on('error', () => {});
  await boss.start();
  try {
    const source = new PgBossConversationStatusChangeSource(boss);
    await assert.rejects(
      source.subscribe(new AbortController().signal),
      /requires a pg-boss database with LISTEN support/,
    );
  } finally {
    await boss.stop({ graceful: false });
    await pglite.close();
  }
});

test('a live listener emits reset on reconnect but not on initial connect', async () => {
  let reconnect = () => {};
  let closes = 0;
  // A database adapter whose LISTEN connection the test reconnects by hand.
  const db: Db = {
    async executeSql() {
      throw new Error('this test only listens');
    },
    listen: async (
      _channel: string,
      _onNotification: (payload: string) => void,
      onReconnect: () => void,
    ) => {
      onReconnect();
      reconnect = onReconnect;
      return {
        close: async () => {
          closes += 1;
        },
      };
    },
  };
  const boss = new PgBoss({ db });
  const source = new PgBossConversationStatusChangeSource(boss);
  const events = await source.subscribe(new AbortController().signal);
  const iterator = events[Symbol.asyncIterator]();
  const first = iterator.next();

  assert.equal(
    await Promise.race([
      first.then(() => 'event'),
      new Promise<'pending'>(
        (resolve) => void setImmediate(resolve, 'pending'),
      ),
    ]),
    'pending',
  );
  reconnect();
  assert.deepEqual(await first, { value: { type: 'reset' }, done: false });

  await iterator.return?.();
  assert.equal(closes, 1);
});
