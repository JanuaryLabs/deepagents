import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import { McpServerPrimitives, McpServerTool } from '@deepagents/mcp-server';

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

  it('keeps two callers of one set apart while their calls overlap', async (t) => {
    await using resources = new AsyncDisposableStack();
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
      ({ authInfo }) => {
        assert.ok(authInfo);
        const server = new McpServer({ name: 'support', version: '1.0.0' });
        primitives.registerAll(server, {
          email: authInfo.clientId,
          staff: authInfo.scopes.includes('staff'),
        });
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
    assert.deepStrictEqual(visitorAnswer.content, [
      { type: 'text', text: 'visitor@example.test' },
    ]);
    assert.deepStrictEqual(agentAnswer.content, [
      { type: 'text', text: 'agent@example.test' },
    ]);
  });
});
