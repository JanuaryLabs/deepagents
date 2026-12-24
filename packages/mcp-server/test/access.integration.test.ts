import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  completable,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  McpServerPrimitives,
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type Context = { email: string; staff: boolean };
type StaffContext = Context & { staff: true };

const signedIn = (context: Context): context is Context =>
  context.email.includes('@');
const staff = (context: Context): context is StaffContext => context.staff;

const connections = [
  { name: 'in memory', protocol: 'legacy', http: false },
  { name: 'over HTTP on 2025-11-25', protocol: 'legacy', http: true },
  {
    name: 'over HTTP on 2026-07-28',
    protocol: { pin: '2026-07-28' },
    http: true,
  },
] as const;

/** Connects a client to the server `build` makes and records each raw answer the server sends. */
async function connect(
  resources: AsyncDisposableStack,
  { protocol, http }: (typeof connections)[number],
  build: () => McpServer,
) {
  const client = new Client(
    { name: 'host', version: '1.0.0' },
    { versionNegotiation: { mode: protocol } },
  );
  const answers: string[] = [];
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
            const headers = JSON.stringify([...response.headers]);
            const body = await response.clone().text();
            answers.push(`${response.status} ${headers} ${body}`);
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
  resources.defer(() => client.close());
  return { client, answers };
}

describe('access', () => {
  void it.each(connections, (connection) =>
    it(`answers a caller the rule refuses as if the tool was never defined, ${connection.name}`, async () => {
      await using resources = new AsyncDisposableStack();
      const closedFor: string[] = [];
      const findTicket = new McpServerTool({
        name: 'find_ticket',
        access: signedIn,
        handler: () => ({ content: [{ type: 'text', text: 'Ticket 7' }] }),
      });
      const closeTicket = new McpServerTool({
        name: 'close_ticket',
        access: staff,
        handler: (_input, { context }) => {
          closedFor.push(context.email);
          return { content: [{ type: 'text', text: 'closed' }] };
        },
      });
      const serve =
        (primitives: McpServerPrimitives<Context>, context: Context) => () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          primitives.registerAll(server, context);
          return server;
        };
      const all = new McpServerPrimitives([findTicket, closeTicket]);
      const withoutIt = new McpServerPrimitives([findTicket]);
      const visitor = { email: 'visitor@example.test', staff: false };
      const agent = { email: 'agent@example.test', staff: true };

      const refused = await connect(resources, connection, serve(all, visitor));
      const missing = await connect(
        resources,
        connection,
        serve(withoutIt, visitor),
      );
      const admitted = await connect(resources, connection, serve(all, agent));
      const refusedList = await refused.client.listTools();
      await missing.client.listTools();
      const admittedList = await admitted.client.listTools();
      const call = { name: 'close_ticket', arguments: {} };
      const notFound = { code: -32602, message: /close_ticket not found/ };
      await assert.rejects(refused.client.callTool(call), notFound);
      await assert.rejects(missing.client.callTool(call), notFound);
      const closed = await admitted.client.callTool(call);

      assert.deepStrictEqual(
        refusedList.tools.map(({ name }) => name),
        ['find_ticket'],
      );
      assert.deepStrictEqual(
        admittedList.tools.map(({ name }) => name),
        ['find_ticket', 'close_ticket'],
      );
      assert.ok(refused.answers.length >= 3);
      assert.deepStrictEqual(refused.answers, missing.answers);
      assert.deepStrictEqual(closed.content, [
        { type: 'text', text: 'closed' },
      ]);
      assert.deepStrictEqual(closedFor, ['agent@example.test']);
    }),
  );

  void it.each(connections, (connection) =>
    it(`answers a caller the rule refuses as if the prompt was never defined, ${connection.name}`, async () => {
      await using resources = new AsyncDisposableStack();
      const writtenFor: string[] = [];
      const summarize = new McpServerPrompt({
        name: 'summarize',
        access: signedIn,
        handler: () => ({ messages: [] }),
      });
      const escalate = new McpServerPrompt({
        name: 'escalate',
        access: staff,
        handler: (_args, { context }) => {
          writtenFor.push(context.email);
          return {
            messages: [
              {
                role: 'user',
                content: { type: 'text', text: 'Call the CTO.' },
              },
            ],
          };
        },
      });
      const serve =
        (primitives: McpServerPrimitives<Context>, context: Context) => () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          primitives.registerAll(server, context);
          return server;
        };
      const all = new McpServerPrimitives([summarize, escalate]);
      const withoutIt = new McpServerPrimitives([summarize]);
      const visitor = { email: 'visitor@example.test', staff: false };
      const agent = { email: 'agent@example.test', staff: true };

      const refused = await connect(resources, connection, serve(all, visitor));
      const missing = await connect(
        resources,
        connection,
        serve(withoutIt, visitor),
      );
      const admitted = await connect(resources, connection, serve(all, agent));
      const refusedList = await refused.client.listPrompts();
      await missing.client.listPrompts();
      const admittedList = await admitted.client.listPrompts();
      const get = { name: 'escalate' };
      const notFound = { code: -32602, message: /escalate not found/ };
      await assert.rejects(refused.client.getPrompt(get), notFound);
      await assert.rejects(missing.client.getPrompt(get), notFound);
      const written = await admitted.client.getPrompt(get);

      assert.deepStrictEqual(
        refusedList.prompts.map(({ name }) => name),
        ['summarize'],
      );
      assert.deepStrictEqual(
        admittedList.prompts.map(({ name }) => name),
        ['summarize', 'escalate'],
      );
      assert.ok(refused.answers.length >= 3);
      assert.deepStrictEqual(refused.answers, missing.answers);
      assert.deepStrictEqual(written.messages, [
        { role: 'user', content: { type: 'text', text: 'Call the CTO.' } },
      ]);
      assert.deepStrictEqual(writtenFor, ['agent@example.test']);
    }),
  );

  void it.each(connections, (connection) =>
    it(`answers a caller the rule refuses as if the resource was never defined, ${connection.name}`, async () => {
      await using resources = new AsyncDisposableStack();
      const readFor: string[] = [];
      const openingHours = new McpServerResource({
        name: 'opening_hours',
        uri: 'support://opening-hours',
        access: signedIn,
        handler: () => ({ contents: [] }),
      });
      const onCall = new McpServerResource({
        name: 'on_call',
        uri: 'support://on-call',
        access: staff,
        handler: (uri, { context }) => {
          readFor.push(context.email);
          return { contents: [{ uri: uri.href, text: 'Ada, 555-0100' }] };
        },
      });
      const serve =
        (primitives: McpServerPrimitives<Context>, context: Context) => () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          primitives.registerAll(server, context);
          return server;
        };
      const all = new McpServerPrimitives([openingHours, onCall]);
      const withoutIt = new McpServerPrimitives([openingHours]);
      const visitor = { email: 'visitor@example.test', staff: false };
      const agent = { email: 'agent@example.test', staff: true };

      const refused = await connect(resources, connection, serve(all, visitor));
      const missing = await connect(
        resources,
        connection,
        serve(withoutIt, visitor),
      );
      const admitted = await connect(resources, connection, serve(all, agent));
      const refusedList = await refused.client.listResources();
      await missing.client.listResources();
      const admittedList = await admitted.client.listResources();
      const read = { uri: 'support://on-call' };
      const notFound = { message: 'Resource not found: support://on-call' };
      await assert.rejects(refused.client.readResource(read), notFound);
      await assert.rejects(missing.client.readResource(read), notFound);
      const answer = await admitted.client.readResource(read);

      assert.deepStrictEqual(
        refusedList.resources.map(({ uri }) => uri),
        ['support://opening-hours'],
      );
      assert.deepStrictEqual(
        admittedList.resources.map(({ uri }) => uri),
        ['support://opening-hours', 'support://on-call'],
      );
      assert.ok(refused.answers.length >= 3);
      assert.deepStrictEqual(refused.answers, missing.answers);
      assert.deepStrictEqual(answer.contents, [
        { uri: 'support://on-call', text: 'Ada, 555-0100' },
      ]);
      assert.deepStrictEqual(readFor, ['agent@example.test']);
    }),
  );

  void it.each(connections, (connection) =>
    it(`completes an argument for the admitted only, and declares completions only to them, ${connection.name}`, async () => {
      await using resources = new AsyncDisposableStack();
      const completed: string[] = [];
      const summarize = new McpServerPrompt({
        name: 'summarize',
        access: signedIn,
        argsSchema: z.object({ queue: z.string() }),
        handler: () => ({ messages: [] }),
      });
      const translate = new McpServerPrompt({
        name: 'translate',
        access: signedIn,
        argsSchema: z.object({
          language: completable(z.string(), () => ['Arabic']),
        }),
        handler: () => ({ messages: [] }),
      });
      const escalate = new McpServerPrompt({
        name: 'escalate',
        access: staff,
        argsSchema: z.object({
          queue: completable(z.string(), (value) => {
            completed.push(value);
            return ['billing', 'bugs', 'sales'].filter((queue) =>
              queue.startsWith(value),
            );
          }),
        }),
        handler: () => ({ messages: [] }),
      });
      const visitor = { email: 'visitor@example.test', staff: false };
      const agent = { email: 'agent@example.test', staff: true };
      const complete = async (
        prompts: ConstructorParameters<typeof McpServerPrimitives<Context>>[0],
        context: Context,
      ) => {
        const { client, answers } = await connect(resources, connection, () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          new McpServerPrimitives(prompts).registerAll(server, context);
          return server;
        });
        const [outcome] = await Promise.allSettled([
          client.complete({
            ref: { type: 'ref/prompt', name: 'escalate' },
            argument: { name: 'queue', value: 'b' },
          }),
        ]);
        return {
          values:
            outcome.status === 'fulfilled'
              ? outcome.value.completion.values
              : undefined,
          declared: client.getServerCapabilities()?.completions,
          answers,
        };
      };

      const admitted = await complete([summarize, escalate], agent);
      const refused = await complete([summarize, escalate], visitor);
      const missing = await complete([summarize], visitor);
      const refusedBesideACompleter = await complete(
        [translate, escalate],
        visitor,
      );
      const missingBesideACompleter = await complete([translate], visitor);

      assert.deepStrictEqual(admitted.values, ['billing', 'bugs']);
      assert.deepStrictEqual(admitted.declared, {});
      assert.equal(refused.values, undefined);
      assert.equal(refused.declared, undefined);
      assert.ok(refused.answers.length >= 2);
      assert.deepStrictEqual(refused.answers, missing.answers);
      assert.equal(refusedBesideACompleter.values, undefined);
      assert.deepStrictEqual(refusedBesideACompleter.declared, {});
      assert.match(
        refusedBesideACompleter.answers.at(-1) ?? '',
        /Prompt escalate not found/,
      );
      assert.deepStrictEqual(
        refusedBesideACompleter.answers,
        missingBesideACompleter.answers,
      );
      assert.deepStrictEqual(completed, ['b']);
    }),
  );

  it('keeps two callers of one set apart while their calls overlap', async (t) => {
    await using resources = new AsyncDisposableStack();
    const built: string[] = [];
    const bothBuilt = Promise.withResolvers<undefined>();
    const running: string[] = [];
    const bothRunning = Promise.withResolvers<undefined>();
    const whoami = new McpServerTool({
      name: 'whoami',
      access: signedIn,
      handler: async (_input, { context }) => {
        running.push(context.email);
        if (running.length === 2) {
          bothRunning.resolve(undefined);
        }
        await untilAborted(bothRunning.promise, t.signal);
        return { content: [{ type: 'text', text: context.email }] };
      },
    });
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: staff,
      handler: () => ({ content: [{ type: 'text', text: 'closed' }] }),
    });
    const primitives = new McpServerPrimitives([whoami, closeTicket]);
    const handler = createMcpHandler(
      async ({ authInfo, requestInfo }) => {
        assert.ok(authInfo);
        const server = new McpServer({ name: 'support', version: '1.0.0' });
        primitives.registerAll(server, {
          email: authInfo.clientId,
          staff: authInfo.scopes.includes('staff'),
        });
        if (requestInfo?.headers.get('mcp-method') === 'tools/call') {
          built.push(authInfo.clientId);
          if (built.length === 2) {
            bothBuilt.resolve(undefined);
          }
          await untilAborted(bothBuilt.promise, t.signal);
        }
        return server;
      },
      { legacy: 'stateless', responseMode: 'json' },
    );
    resources.defer(() => handler.close());
    const signIn = async (clientId: string, scopes: string[]) => {
      const authInfo = { token: `token of ${clientId}`, clientId, scopes };
      const client = new Client(
        { name: 'host', version: '1.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      );
      resources.defer(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
          fetch: (input, init) =>
            handler.fetch(new Request(input, init), { authInfo }),
        }),
      );
      return client;
    };
    const [visitor, agent] = await Promise.all([
      signIn('visitor@example.test', []),
      signIn('agent@example.test', ['staff']),
    ]);

    const [visitorList, agentList, visitorAnswer, agentAnswer] =
      await Promise.all([
        visitor.listTools(),
        agent.listTools(),
        visitor.callTool({ name: 'whoami' }),
        agent.callTool({ name: 'whoami' }),
      ]);

    assert.deepStrictEqual(
      visitorList.tools.map(({ name }) => name),
      ['whoami'],
    );
    assert.deepStrictEqual(
      agentList.tools.map(({ name }) => name),
      ['whoami', 'close_ticket'],
    );
    assert.deepStrictEqual(built.toSorted(), [
      'agent@example.test',
      'visitor@example.test',
    ]);
    assert.deepStrictEqual(visitorAnswer.content, [
      { type: 'text', text: 'visitor@example.test' },
    ]);
    assert.deepStrictEqual(agentAnswer.content, [
      { type: 'text', text: 'agent@example.test' },
    ]);
  });
});
