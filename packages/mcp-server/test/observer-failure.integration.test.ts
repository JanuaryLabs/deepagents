import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';

import {
  type McpObserver,
  McpObserverFailedWarning,
  McpServerPrimitives,
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type Context = { email: string };

const signedIn = (context: Context): context is Context =>
  context.email.includes('@');

const connections = [
  { connection: 'in memory', protocol: 'legacy', http: false },
  { connection: 'over HTTP on 2025-11-25', protocol: 'legacy', http: true },
  {
    connection: 'over HTTP on 2026-07-28',
    protocol: { pin: '2026-07-28' },
    http: true,
  },
] as const;

const runs = (['tool', 'prompt', 'resource'] as const).flatMap((kind) =>
  connections.map((connection) => ({ kind, ...connection })),
);

/** Runs the handler of one kind for a client, and gives the raw answers the client got for that call. */
async function answersTo(
  { kind, protocol, http }: (typeof runs)[number],
  observers: readonly McpObserver[],
  handlerError?: Error,
) {
  await using resources = new AsyncDisposableStack();
  const failWhenAsked = () => {
    if (handlerError !== undefined) {
      throw handlerError;
    }
  };
  const primitives = new McpServerPrimitives(
    [
      new McpServerTool({
        name: 'find_ticket',
        access: signedIn,
        handler: () => {
          failWhenAsked();
          return { content: [{ type: 'text', text: 'handled' }] };
        },
      }),
      new McpServerPrompt({
        name: 'find_ticket',
        access: signedIn,
        handler: () => {
          failWhenAsked();
          return {
            messages: [
              { role: 'user', content: { type: 'text', text: 'handled' } },
            ],
          };
        },
      }),
      new McpServerResource({
        name: 'find_ticket',
        uri: 'support://ticket',
        access: signedIn,
        handler: (uri) => {
          failWhenAsked();
          return { contents: [{ uri: uri.href, text: 'handled' }] };
        },
      }),
    ],
    { observe: { clock: globalThis, observers } },
  );
  const build = () => {
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    primitives.registerAll(server, { email: 'agent@example.test' });
    return server;
  };
  const client = new Client(
    { name: 'host', version: '1.0.0' },
    { versionNegotiation: { mode: protocol } },
  );
  const answers: string[] = [];
  resources.defer(() => client.close());
  if (http) {
    const handler = createMcpHandler(build, {
      legacy: 'stateless',
      responseMode: 'json',
    });
    resources.defer(() => handler.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          const response = await handler.fetch(request);
          if (request.method === 'POST') {
            answers.push(`${response.status} ${await response.clone().text()}`);
          }
          return response;
        },
      }),
    );
  } else {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const send = serverSide.send.bind(serverSide);
    serverSide.send = (message, options) => {
      answers.push(JSON.stringify(message));
      return send(message, options);
    };
    await build().connect(serverSide);
    await client.connect(clientSide);
  }
  answers.length = 0;
  const call = {
    tool: () => client.callTool({ name: 'find_ticket' }),
    prompt: () => client.getPrompt({ name: 'find_ticket' }),
    resource: () => client.readResource({ uri: 'support://ticket' }),
  }[kind];
  await Promise.allSettled([call()]);
  assert.equal(answers.length, 1);
  assert.ok(answers[0].includes(handlerError?.message ?? 'handled'));
  return answers;
}

/** Collects the observer warnings that match, until it is disposed. The tests of this file run at the same time in one process, so each must match its own. */
function observerWarnings(
  matches: (warning: McpObserverFailedWarning) => boolean,
) {
  const warnings: McpObserverFailedWarning[] = [];
  const first = Promise.withResolvers<undefined>();
  const collect = (warning: Error) => {
    if (warning instanceof McpObserverFailedWarning && matches(warning)) {
      warnings.push(warning);
      first.resolve(undefined);
    }
  };
  process.on('warning', collect);
  return {
    /** Waits for the first warning, and one more turn of the event loop for a second one. */
    settled: async (signal: AbortSignal) => {
      await untilAborted(first.promise, signal);
      await setImmediate();
      return warnings;
    },
    [Symbol.dispose]: () => {
      process.off('warning', collect);
    },
  };
}

/** Collects the warnings about one thrown value, until it is disposed. */
const warningsAbout = (failure: unknown) =>
  observerWarnings(({ cause }) => cause === failure);

/** Two observers that write to one log, one for each side of a failing observer. */
function witnesses() {
  const told: string[] = [];
  const witness =
    (who: string): McpObserver =>
    () => {
      told.push(`${who} start`);
      return ({ outcome }) => {
        told.push(`${who} end ${outcome}`);
      };
    };
  return { told, earlier: witness('earlier'), later: witness('later') };
}

/** Lets a test pass what only a host without types can pass. */
const isObserver = (value: unknown): value is McpObserver =>
  typeof value === 'function';

describe('a failing observer', () => {
  void it.each(runs, (run) =>
    it(`that throws at the start costs only its own report, for a ${run.kind} ${run.connection}`, async (t) => {
      const failure = new Error('the log is down');
      const call = new AsyncLocalStorage<'observed'>();
      using emitted = observerWarnings(() => call.getStore() === 'observed');
      const { told, earlier, later } = witnesses();
      const failing: McpObserver = () => {
        throw failure;
      };

      const undisturbed = await answersTo(run, []);
      const answers = await call.run('observed', () =>
        answersTo(run, [earlier, failing, later]),
      );
      const warnings = await emitted.settled(t.signal);

      assert.deepStrictEqual(answers, undisturbed);
      assert.deepStrictEqual(told, [
        'earlier start',
        'later start',
        'earlier end success',
        'later end success',
      ]);
      assert.equal(warnings.length, 1);
      const [warning] = warnings;
      assert.equal(warning.name, 'McpObserverFailedWarning');
      assert.equal(warning.code, 'DEEPAGENTS_MCP_SERVER_OBSERVER_FAILED');
      assert.equal(warning.detail, `${run.kind}: find_ticket`);
      assert.equal(warning.cause, failure);
      assert.equal(
        warning.message,
        'An observer failed, and the call goes on without it: the log is down',
      );
    }),
  );

  void it.each(runs, (run) =>
    it(`whose start is asynchronous and rejects costs only its own report, for a ${run.kind} ${run.connection}`, async (t) => {
      const failure = new Error('the log is down');
      using emitted = warningsAbout(failure);
      const { told, earlier, later } = witnesses();
      const failing: unknown = () => Promise.reject(failure);
      assert.ok(isObserver(failing));

      const undisturbed = await answersTo(run, []);
      const answers = await answersTo(run, [earlier, failing, later]);
      const warnings = await emitted.settled(t.signal);

      assert.deepStrictEqual(answers, undisturbed);
      assert.deepStrictEqual(told, [
        'earlier start',
        'later start',
        'earlier end success',
        'later end success',
      ]);
      assert.deepStrictEqual(
        warnings.map(({ detail }) => detail),
        [`${run.kind}: find_ticket`],
      );
    }),
  );

  it('whose start is asynchronous and fulfills gets no end, and one warning that says why', async (t) => {
    const call = new AsyncLocalStorage<'observed'>();
    using emitted = observerWarnings(() => call.getStore() === 'observed');
    const ends: string[] = [];
    const asynchronous: unknown = () =>
      Promise.resolve(() => {
        ends.push('end');
      });
    assert.ok(isObserver(asynchronous));

    for (const run of runs) {
      const undisturbed = await answersTo(run, []);
      const answers: string[] = await call.run('observed', () =>
        answersTo(run, [asynchronous]),
      );
      assert.deepStrictEqual(answers, undisturbed);
    }
    const warnings = await emitted.settled(t.signal);

    assert.deepStrictEqual(
      warnings.map(({ detail }) => detail),
      runs.map(({ kind }) => `${kind}: find_ticket`),
    );
    for (const { cause, message } of warnings) {
      assert.ok(cause instanceof TypeError);
      assert.match(message, /returned a promise/);
    }
    assert.deepStrictEqual(ends, []);
  });

  void it.each(
    runs.flatMap((run) => [
      { run, handlerError: undefined, outcome: 'success' },
      { run, handlerError: new Error('no such ticket'), outcome: 'error' },
    ]),
    ({ run, handlerError, outcome }) =>
      it(`that fails at the end costs only its own report, for a ${run.kind} that ends in ${outcome} ${run.connection}`, async (t) => {
        const thrown = new Error('the log is down');
        const rejected = new Error('the log is full');
        const rejectedLater = new Error('the log is slow and down');
        using emittedForThrown = warningsAbout(thrown);
        using emittedForRejected = warningsAbout(rejected);
        using emittedForRejectedLater = warningsAbout(rejectedLater);
        const { told, earlier, later } = witnesses();
        const write = Promise.withResolvers<undefined>();
        const observers = [
          earlier,
          () => () => {
            throw thrown;
          },
          () => () => Promise.reject(rejected),
          () => () => write.promise,
          later,
        ];

        const undisturbed = await answersTo(run, [], handlerError);
        const answers = await answersTo(run, observers, handlerError);
        write.reject(rejectedLater);
        const warnings = await Promise.all(
          [emittedForThrown, emittedForRejected, emittedForRejectedLater].map(
            (emitted) => emitted.settled(t.signal),
          ),
        );

        assert.deepStrictEqual(answers, undisturbed);
        assert.deepStrictEqual(told, [
          'earlier start',
          'later start',
          `earlier end ${outcome}`,
          `later end ${outcome}`,
        ]);
        assert.deepStrictEqual(
          warnings.map((each) => each.map(({ detail }) => detail)),
          [
            [`${run.kind}: find_ticket`],
            [`${run.kind}: find_ticket`],
            [`${run.kind}: find_ticket`],
          ],
        );
      }),
  );

  void it.each(runs, (run) =>
    it(`whose end never settles does not hold back the answer, for a ${run.kind} ${run.connection}`, async () => {
      const { told, earlier, later } = witnesses();
      const write = Promise.withResolvers<undefined>();
      const observers = [earlier, () => () => write.promise, later];

      const undisturbed = await answersTo(run, []);
      const answers = await answersTo(run, observers);

      assert.deepStrictEqual(answers, undisturbed);
      assert.deepStrictEqual(told, [
        'earlier start',
        'later start',
        'earlier end success',
        'later end success',
      ]);
    }),
  );

  void it.each(runs, (run) =>
    it(`that throws a value with no string form, or an error whose message cannot be read, costs only its own report, for a ${run.kind} ${run.connection}`, async (t) => {
      const atTheStart: unknown = Object.create(null);
      const atTheEnd: unknown = Object.create(null, {
        [inspect.custom]: {
          value: () => {
            throw new Error('the value cannot be shown');
          },
        },
      });
      const unreadable = Object.defineProperty(new Error(), 'message', {
        get: () => {
          throw new Error('the message cannot be read');
        },
      });
      using emittedAtTheStart = warningsAbout(atTheStart);
      using emittedAtTheEnd = warningsAbout(atTheEnd);
      using emittedForUnreadable = warningsAbout(unreadable);
      const { told, earlier, later } = witnesses();
      const failsAtTheStart: McpObserver = () => {
        throw atTheStart;
      };
      const failsAtTheEnd: McpObserver = () => () => {
        throw atTheEnd;
      };
      const throwsAnUnreadableError: McpObserver = () => () => {
        throw unreadable;
      };

      const undisturbed = await answersTo(run, []);
      const answers = await answersTo(run, [
        earlier,
        failsAtTheStart,
        failsAtTheEnd,
        throwsAnUnreadableError,
        later,
      ]);
      const warnings = [
        ...(await emittedAtTheStart.settled(t.signal)),
        ...(await emittedAtTheEnd.settled(t.signal)),
        ...(await emittedForUnreadable.settled(t.signal)),
      ];

      assert.deepStrictEqual(answers, undisturbed);
      assert.deepStrictEqual(told, [
        'earlier start',
        'later start',
        'earlier end success',
        'later end success',
      ]);
      assert.deepStrictEqual(
        warnings.map(({ detail }) => detail),
        [
          `${run.kind}: find_ticket`,
          `${run.kind}: find_ticket`,
          `${run.kind}: find_ticket`,
        ],
      );
      for (const { message } of warnings) {
        assert.match(
          message,
          /^An observer failed, and the call goes on without it: \[(Object: null prototype|object Error)\]/,
        );
      }
    }),
  );
});
