import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  inputRequired,
} from '@modelcontextprotocol/server';
import { TestClock } from '@testrig/clock';
import { describe, it } from '@testrig/parameterized';
import { untilAborted } from '@zukhruf/async';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';

import {
  type McpObserver,
  McpObserverFailedWarning,
  type McpOperation,
  type McpOperationEnd,
  McpServerPrimitives,
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type Context = { email: string };

const signedIn = (context: Context): context is Context =>
  context.email.includes('@');

/** An observer that keeps each report of a run. */
function recorder() {
  const reports: { operation: McpOperation; end: McpOperationEnd }[] = [];
  const observer: McpObserver = (operation) => (end) => {
    reports.push({ operation, end });
  };
  return { reports, observer };
}

/** Serves the set, and what the host adds to the server itself, to a client in memory that cannot be asked for input. */
async function connect(
  resources: AsyncDisposableStack,
  primitives: McpServerPrimitives<Context>,
  addTo?: (server: McpServer) => void,
) {
  const server = new McpServer({ name: 'support', version: '1.0.0' });
  const client = new Client({ name: 'host', version: '1.0.0' });
  resources.defer(() => client.close());
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  primitives.registerAll(server, { email: 'agent@example.test' });
  addTo?.(server);
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

describe('the report of a handler run', () => {
  void it.each(
    [
      { thrown: new Error('the database is down'), code: -32603 },
      {
        thrown: new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'no such ticket',
        ),
        code: -32602,
      },
    ],
    ({ thrown, code }) =>
      it(`gives the very value a handler threw, and the client gets its message: ${thrown.message}`, async () => {
        await using resources = new AsyncDisposableStack();
        const { reports, observer } = recorder();
        const fail = () => {
          throw thrown;
        };
        const client = await connect(
          resources,
          new McpServerPrimitives(
            [
              new McpServerTool({
                name: 'find_ticket',
                access: signedIn,
                handler: fail,
              }),
              new McpServerPrompt({
                name: 'reply_to_ticket',
                access: signedIn,
                handler: fail,
              }),
              new McpServerResource({
                name: 'opening_hours',
                uri: 'support://opening-hours',
                access: signedIn,
                handler: fail,
              }),
            ],
            { observe: { clock: globalThis, observers: [observer] } },
          ),
        );

        const answer = await client.callTool({ name: 'find_ticket' });
        const refusal = { code, message: thrown.message };
        await assert.rejects(
          client.getPrompt({ name: 'reply_to_ticket' }),
          refusal,
        );
        await assert.rejects(
          client.readResource({ uri: 'support://opening-hours' }),
          refusal,
        );

        assert.equal(answer.isError, true);
        assert.deepStrictEqual(answer.content, [
          { type: 'text', text: thrown.message },
        ]);
        assert.deepStrictEqual(
          reports.map(({ operation }) => operation),
          [
            { kind: 'tool', name: 'find_ticket', input: undefined },
            { kind: 'prompt', name: 'reply_to_ticket', input: undefined },
            { kind: 'resource', name: 'opening_hours' },
          ],
        );
        for (const { end } of reports) {
          assert.equal(end.outcome, 'error');
          assert.equal(end.error, thrown);
          assert.equal(typeof end.durationMs, 'number');
        }
      }),
  );

  it('gives a thrown string as it is; the client gets it from a tool, and "Internal error" from a prompt and a resource', async () => {
    await using resources = new AsyncDisposableStack();
    const { reports, observer } = recorder();
    const thrown: unknown = 'the database is down';
    const fail = () => {
      throw thrown;
    };
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            handler: fail,
          }),
          new McpServerPrompt({
            name: 'reply_to_ticket',
            access: signedIn,
            handler: fail,
          }),
          new McpServerResource({
            name: 'opening_hours',
            uri: 'support://opening-hours',
            access: signedIn,
            handler: fail,
          }),
        ],
        {
          observe: {
            clock: { performance: { now: () => 0 } },
            observers: [observer],
          },
        },
      ),
    );

    const answer = await client.callTool({ name: 'find_ticket' });
    const refusal = { code: -32603, message: 'Internal error' };
    await assert.rejects(
      client.getPrompt({ name: 'reply_to_ticket' }),
      refusal,
    );
    await assert.rejects(
      client.readResource({ uri: 'support://opening-hours' }),
      refusal,
    );

    assert.equal(answer.isError, true);
    assert.deepStrictEqual(answer.content, [
      { type: 'text', text: 'the database is down' },
    ]);
    const end = { outcome: 'error', error: thrown, durationMs: 0 };
    assert.deepStrictEqual(reports, [
      {
        operation: { kind: 'tool', name: 'find_ticket', input: undefined },
        end,
      },
      {
        operation: {
          kind: 'prompt',
          name: 'reply_to_ticket',
          input: undefined,
        },
        end,
      },
      { operation: { kind: 'resource', name: 'opening_hours' }, end },
    ]);
  });

  it('reads isError as tool_error for a tool alone', async () => {
    await using resources = new AsyncDisposableStack();
    const { reports, observer } = recorder();
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            handler: () => ({
              isError: true,
              content: [{ type: 'text', text: 'no such ticket' }],
            }),
          }),
          new McpServerPrompt({
            name: 'reply_to_ticket',
            access: signedIn,
            handler: () => ({ isError: true, messages: [] }),
          }),
          new McpServerResource({
            name: 'opening_hours',
            uri: 'support://opening-hours',
            access: signedIn,
            handler: () => ({ isError: true, contents: [] }),
          }),
        ],
        { observe: { clock: globalThis, observers: [observer] } },
      ),
    );

    const answer = await client.callTool({ name: 'find_ticket' });
    await client.getPrompt({ name: 'reply_to_ticket' });
    await client.readResource({ uri: 'support://opening-hours' });

    assert.equal(answer.isError, true);
    assert.deepStrictEqual(
      reports.map(({ operation, end }) => [operation.kind, end.outcome]),
      [
        ['tool', 'tool_error'],
        ['prompt', 'success'],
        ['resource', 'success'],
      ],
    );
  });

  it("has the handler's own time on the given clock, and nothing of the context", async (t) => {
    await using resources = new AsyncDisposableStack();
    await using handlerClock = new TestClock(t, 0);
    let observersTook = 0;
    const clock = {
      performance: {
        now: () => handlerClock.performance.now() + observersTook,
      },
    };
    const slow: McpObserver = () => {
      observersTook += 100;
      return () => {
        observersTook += 100;
      };
    };
    const calls: { start: unknown[]; end: unknown[] }[] = [];
    const observer: McpObserver =
      (...start) =>
      (...end) => {
        calls.push({ start, end });
      };
    const outage = new Error('the database is down');
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            inputSchema: z.object({ id: z.string() }),
            handler: async ({ id }) => {
              await handlerClock.tick(250);
              return { content: [{ type: 'text', text: `Ticket ${id}` }] };
            },
          }),
          new McpServerTool({
            name: 'close_ticket',
            access: signedIn,
            handler: async () => {
              await handlerClock.tick(40);
              throw outage;
            },
          }),
        ],
        { observe: { clock, observers: [slow, observer, slow] } },
      ),
    );

    await client.callTool({ name: 'find_ticket', arguments: { id: '7' } });
    await client.callTool({ name: 'close_ticket' });

    assert.deepStrictEqual(calls, [
      {
        start: [{ kind: 'tool', name: 'find_ticket', input: { id: '7' } }],
        end: [
          {
            outcome: 'success',
            result: { content: [{ type: 'text', text: 'Ticket 7' }] },
            durationMs: 250,
          },
        ],
      },
      {
        start: [{ kind: 'tool', name: 'close_ticket', input: undefined }],
        end: [{ outcome: 'error', error: outage, durationMs: 40 }],
      },
    ]);
  });

  it('gives the parsed input and the returned result of a tool and a prompt, and names a resource as registered, never by the URI', async () => {
    await using resources = new AsyncDisposableStack();
    const { reports, observer } = recorder();
    const found = { content: [] };
    const reply = { messages: [] };
    const hours = { contents: [] };
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            inputSchema: z.object({ id: z.coerce.number() }),
            handler: () => found,
          }),
          new McpServerPrompt({
            name: 'reply_to_ticket',
            access: signedIn,
            argsSchema: z.object({ id: z.coerce.number() }),
            handler: () => reply,
          }),
          new McpServerResource({
            name: 'opening_hours',
            uri: 'support://opening-hours',
            access: signedIn,
            handler: () => hours,
          }),
        ],
        {
          observe: {
            clock: { performance: { now: () => 0 } },
            observers: [observer],
          },
        },
      ),
    );

    await client.callTool({ name: 'find_ticket', arguments: { id: '7' } });
    await client.getPrompt({ name: 'reply_to_ticket', arguments: { id: '7' } });
    await client.readResource({ uri: 'support://opening-hours' });

    const input = { id: 7 };
    const end = { outcome: 'success', durationMs: 0 };
    assert.deepStrictEqual(reports, [
      {
        operation: { kind: 'tool', name: 'find_ticket', input },
        end: { ...end, result: found },
      },
      {
        operation: { kind: 'prompt', name: 'reply_to_ticket', input },
        end: { ...end, result: reply },
      },
      {
        operation: { kind: 'resource', name: 'opening_hours' },
        end: { ...end, result: hours },
      },
    ]);
  });

  it('reaches the observers in the order of the list, around the handler', async () => {
    await using resources = new AsyncDisposableStack();
    const log: string[] = [];
    const observe =
      (who: string): McpObserver =>
      () => {
        log.push(`${who} start`);
        return () => {
          log.push(`${who} end`);
        };
      };
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            handler: () => {
              log.push('handler');
              return { content: [] };
            },
          }),
        ],
        {
          observe: {
            clock: globalThis,
            observers: [observe('count'), observe('log'), observe('alert')],
          },
        },
      ),
    );

    await client.callTool({ name: 'find_ticket' });

    assert.deepStrictEqual(log, [
      'count start',
      'log start',
      'alert start',
      'handler',
      'count end',
      'log end',
      'alert end',
    ]);
  });

  it('reaches an asynchronous end function, which the client does not wait for and whose success gives no warning', async (t) => {
    await using resources = new AsyncDisposableStack();
    const warnings: McpObserverFailedWarning[] = [];
    const collect = (warning: Error) => {
      if (
        warning instanceof McpObserverFailedWarning &&
        warning.detail === 'tool: export_tickets'
      ) {
        warnings.push(warning);
      }
    };
    process.on('warning', collect);
    resources.defer(() => {
      process.off('warning', collect);
    });
    const logIsUp = Promise.withResolvers<undefined>();
    const ends: McpOperationEnd[] = [];
    const writes: Promise<void>[] = [];
    const write = async (end: McpOperationEnd) => {
      await logIsUp.promise;
      ends.push(end);
    };
    const observer: McpObserver = () => async (end) => {
      const writing = write(end);
      writes.push(writing);
      await writing;
    };
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'export_tickets',
            access: signedIn,
            handler: () => ({ content: [{ type: 'text', text: 'handled' }] }),
          }),
        ],
        {
          observe: {
            clock: { performance: { now: () => 0 } },
            observers: [observer],
          },
        },
      ),
    );

    const answer = await client.callTool({ name: 'export_tickets' });
    const writtenBeforeTheAnswer = ends.length;
    logIsUp.resolve(undefined);
    await untilAborted(Promise.all(writes), t.signal);
    await setImmediate();

    assert.deepStrictEqual(answer.content, [{ type: 'text', text: 'handled' }]);
    assert.equal(writtenBeforeTheAnswer, 0);
    assert.deepStrictEqual(ends, [
      {
        outcome: 'success',
        result: { content: [{ type: 'text', text: 'handled' }] },
        durationMs: 0,
      },
    ]);
    assert.deepStrictEqual(warnings, []);
  });

  it('is absent for a call that no handler of the set ran for', async () => {
    await using resources = new AsyncDisposableStack();
    const { reports, observer } = recorder();
    const primitives = new McpServerPrimitives(
      [
        new McpServerTool({
          name: 'find_ticket',
          access: signedIn,
          inputSchema: z.object({ id: z.string() }),
          handler: () => ({ content: [] }),
        }),
        new McpServerTool({
          name: 'close_ticket',
          access: (context: Context): context is Context =>
            context.email === 'cto@example.test',
          handler: () => ({ content: [] }),
        }),
        new McpServerPrompt({
          name: 'reply_to_ticket',
          access: signedIn,
          argsSchema: z.object({ id: z.string() }),
          handler: () => ({ messages: [] }),
        }),
      ],
      { observe: { clock: globalThis, observers: [observer] } },
    );
    const client = await connect(resources, primitives, (server) => {
      server.registerTool('ping', {}, () => ({ content: [] }));
    });

    const refusedInput = await client.callTool({ name: 'find_ticket' });
    await assert.rejects(client.getPrompt({ name: 'reply_to_ticket' }), {
      code: -32602,
    });
    await assert.rejects(client.callTool({ name: 'no_such_tool' }), {
      code: -32602,
    });
    await assert.rejects(client.callTool({ name: 'close_ticket' }), {
      code: -32602,
    });
    const hostTool = await client.callTool({ name: 'ping' });
    const reportsBeforeARun = reports.length;
    await client.callTool({ name: 'find_ticket', arguments: { id: '7' } });

    assert.equal(refusedInput.isError, true);
    assert.deepStrictEqual(hostTool.content, []);
    assert.equal(reportsBeforeARun, 0);
    assert.deepStrictEqual(
      reports.map(({ operation }) => operation.name),
      ['find_ticket'],
    );
  });

  it('says success for a handler that returned what the client then refuses', async () => {
    await using resources = new AsyncDisposableStack();
    const { reports, observer } = recorder();
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            outputSchema: z.object({ id: z.string().min(3) }),
            handler: () => ({ structuredContent: { id: '7' } }),
          }),
          new McpServerPrompt({
            name: 'reply_to_ticket',
            access: signedIn,
            handler: () => {
              const result = { messages: [] };
              Reflect.deleteProperty(result, 'messages');
              return result;
            },
          }),
          new McpServerResource({
            name: 'opening_hours',
            uri: 'support://opening-hours',
            access: signedIn,
            handler: () => {
              const result = { contents: [] };
              Reflect.deleteProperty(result, 'contents');
              return result;
            },
          }),
        ],
        { observe: { clock: globalThis, observers: [observer] } },
      ),
    );

    const answer = await client.callTool({ name: 'find_ticket' });
    await assert.rejects(client.getPrompt({ name: 'reply_to_ticket' }), {
      message: /Invalid result for prompts\/get/,
    });
    await assert.rejects(
      client.readResource({ uri: 'support://opening-hours' }),
      { message: /Invalid result for resources\/read/ },
    );

    assert.equal(answer.isError, true);
    assert.deepStrictEqual(
      reports.map(({ operation, end }) => [operation.name, end.outcome]),
      [
        ['find_ticket', 'success'],
        ['reply_to_ticket', 'success'],
        ['opening_hours', 'success'],
      ],
    );
  });

  it('says error for a handler that rejects because the client cancelled', async (t) => {
    await using resources = new AsyncDisposableStack();
    const running = Promise.withResolvers<undefined>();
    const reported = Promise.withResolvers<McpOperationEnd>();
    const never = Promise.withResolvers<undefined>();
    const cancellation = new AbortController();
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'find_ticket',
            access: signedIn,
            handler: async (_input, { mcp }) => {
              running.resolve(undefined);
              await untilAborted(never.promise, mcp.mcpReq.signal);
              return { content: [] };
            },
          }),
        ],
        { observe: { clock: globalThis, observers: [() => reported.resolve] } },
      ),
    );

    const call = client.callTool(
      { name: 'find_ticket' },
      { signal: cancellation.signal },
    );
    await untilAborted(running.promise, t.signal);
    cancellation.abort(new Error('the user left'));
    await assert.rejects(call, /the user left/);
    const end = await untilAborted(reported.promise, t.signal);

    assert.equal(end.outcome, 'error');
  });

  it('says input_required for a handler that asks a client that cannot be asked', async () => {
    await using resources = new AsyncDisposableStack();
    const { reports, observer } = recorder();
    const ask = () =>
      inputRequired({
        inputRequests: {
          why: inputRequired.elicit({
            message: 'Why?',
            requestedSchema: z.object({ reason: z.string() }),
          }),
        },
      });
    const client = await connect(
      resources,
      new McpServerPrimitives(
        [
          new McpServerTool({
            name: 'close_ticket',
            access: signedIn,
            handler: ask,
          }),
          new McpServerPrompt({
            name: 'explain_closing',
            access: signedIn,
            handler: ask,
          }),
          new McpServerResource({
            name: 'audit_log',
            uri: 'support://audit-log',
            access: signedIn,
            handler: ask,
          }),
        ],
        { observe: { clock: globalThis, observers: [observer] } },
      ),
    );

    const refusal = { code: -32603, message: /did not declare/ };
    const answer = await client.callTool({ name: 'close_ticket' });
    await assert.rejects(
      client.getPrompt({ name: 'explain_closing' }),
      refusal,
    );
    await assert.rejects(
      client.readResource({ uri: 'support://audit-log' }),
      refusal,
    );

    assert.equal(answer.isError, true);
    assert.deepStrictEqual(
      reports.map(({ operation, end }) => [operation.kind, end.outcome]),
      [
        ['tool', 'input_required'],
        ['prompt', 'input_required'],
        ['resource', 'input_required'],
      ],
    );
  });
});
