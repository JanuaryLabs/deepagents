import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  type ServerContext,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import { McpServerPrimitives, McpServerTool } from '@deepagents/mcp-server';

type Ticket = { id: string; subject: string; reader: string };
type Context = {
  tickets: ReadonlyMap<string, Ticket>;
  user?: { email: string };
};
type SignedInContext = Context & { user: { email: string } };

const signedIn = (context: Context): context is SignedInContext =>
  context.user !== undefined;

const ticket = {
  id: '7',
  subject: 'The printer is on fire',
  reader: 'agent@example.test',
};
const agent: Context = {
  tickets: new Map([[ticket.id, ticket]]),
  user: { email: 'agent@example.test' },
};

describe('a tool', () => {
  it('is listed with the SDK fields it was given, and answers from its typed input and the context', async () => {
    await using resources = new AsyncDisposableStack();
    const fields = {
      title: 'Find a ticket',
      description: 'Find a ticket by its number.',
      annotations: { readOnlyHint: true, openWorldHint: false },
      icons: [
        { src: 'https://support.test/ticket.png', mimeType: 'image/png' },
      ],
      _meta: { 'support.test/team': 'desk' },
    };
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: signedIn,
      ...fields,
      inputSchema: z.object({ number: z.coerce.string() }),
      outputSchema: z.object({ id: z.string(), subject: z.string() }),
      handler: ({ number }, { context }) => {
        const found = context.tickets.get(number);
        assert.ok(found);
        assert.equal(found.reader, context.user.email);
        return { structuredContent: { id: found.id, subject: found.subject } };
      },
    });
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    new McpServerPrimitives([findTicket]).registerAll(server, agent);
    await server.connect(serverSide);
    await client.connect(clientSide);

    const { tools } = await client.listTools();
    const answer = await client.callTool({
      name: 'find_ticket',
      arguments: { number: 7 },
    });

    const [listed] = tools;
    assert.equal(tools.length, 1);
    assert.partialDeepStrictEqual(listed, { name: 'find_ticket', ...fields });
    assert.deepStrictEqual(listed.inputSchema.required, ['number']);
    assert.deepStrictEqual(listed.outputSchema?.['required'], [
      'id',
      'subject',
    ]);
    assert.deepStrictEqual(answer.structuredContent, {
      id: '7',
      subject: 'The printer is on fire',
    });
    assert.deepStrictEqual(answer.content, [
      { type: 'text', text: '{"id":"7","subject":"The printer is on fire"}' },
    ]);
    assert.notEqual(answer.isError, true);
  });

  it('does not run for arguments its inputSchema refuses, and its result is refused when its outputSchema does not fit', async () => {
    await using resources = new AsyncDisposableStack();
    const ranFor: string[] = [];
    const reports: string[] = [];
    const renameTicket = new McpServerTool({
      name: 'rename_ticket',
      access: signedIn,
      inputSchema: z.object({ subject: z.string().max(20) }),
      outputSchema: z.object({ subject: z.string().min(3) }),
      handler: ({ subject }) => {
        ranFor.push(subject);
        return { structuredContent: { subject } };
      },
    });
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    new McpServerPrimitives([renameTicket], {
      observe: {
        clock: globalThis,
        observers: [
          () =>
            ({ outcome }) => {
              reports.push(outcome);
            },
        ],
      },
    }).registerAll(server, agent);
    await server.connect(serverSide);
    await client.connect(clientSide);
    const rename = async (subject: string) => {
      const { isError, content, structuredContent } = await client.callTool({
        name: 'rename_ticket',
        arguments: { subject },
      });
      return { isError, structuredContent, text: JSON.stringify(content) };
    };

    const refusedInput = await rename('A printer on fire again');
    const ranForRefusedInput = ranFor.length;
    const refusedOutput = await rename('x');

    assert.equal(refusedInput.isError, true);
    assert.match(refusedInput.text, /Input validation error/);
    assert.equal(ranForRefusedInput, 0);
    assert.equal(refusedOutput.isError, true);
    assert.equal(refusedOutput.structuredContent, undefined);
    assert.match(refusedOutput.text, /Output validation error/);
    assert.deepStrictEqual(ranFor, ['x']);
    assert.deepStrictEqual(reports, ['success']);
  });

  it('is described to each caller from the context its rule admitted', async () => {
    await using resources = new AsyncDisposableStack();
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: signedIn,
      description: ({ user, tickets }) =>
        `Find one of the ${tickets.size} tickets ${user.email} may read.`,
      handler: () => ({ content: [] }),
    });
    const primitives = new McpServerPrimitives([findTicket]);
    const describeTo = async (context: Context) => {
      const server = new McpServer({ name: 'support', version: '1.0.0' });
      const client = new Client({ name: 'host', version: '1.0.0' });
      resources.defer(() => client.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      primitives.registerAll(server, context);
      await server.connect(serverSide);
      await client.connect(clientSide);
      const { tools } = await client.listTools();
      return tools.map(({ description }) => description);
    };

    const agentSees = await describeTo(agent);
    const customerSees = await describeTo({
      tickets: new Map(),
      user: { email: 'customer@example.test' },
    });

    assert.deepStrictEqual(agentSees, [
      'Find one of the 1 tickets agent@example.test may read.',
    ]);
    assert.deepStrictEqual(customerSees, [
      'Find one of the 0 tickets customer@example.test may read.',
    ]);
  });

  void it.each(['2025-11-25', '2026-07-28'], (revision) =>
    it(`gets the SDK's own context as mcp, beside the host's values, on ${revision}`, async () => {
      await using resources = new AsyncDisposableStack();
      const authInfo = {
        token: 'token-of-the-agent',
        clientId: 'desk',
        scopes: ['tickets:read'],
      };
      const runs: { context: Context; mcp: ServerContext }[] = [];
      const findTicket = new McpServerTool({
        name: 'find_ticket',
        access: signedIn,
        handler: (_input, { context, mcp }) => {
          runs.push({ context, mcp });
          return { content: [] };
        },
      });
      const primitives = new McpServerPrimitives([findTicket]);
      const handler = createMcpHandler(
        () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          primitives.registerAll(server, agent);
          return server;
        },
        { legacy: 'stateless', responseMode: 'json' },
      );
      resources.defer(() => handler.close());
      const client = new Client(
        { name: 'host', version: '1.0.0' },
        {
          versionNegotiation: {
            mode: revision === '2026-07-28' ? { pin: revision } : 'legacy',
          },
        },
      );
      resources.defer(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
          fetch: (input, init) =>
            handler.fetch(new Request(input, init), { authInfo }),
        }),
      );

      await client.callTool({ name: 'find_ticket' });

      const [run] = runs;
      assert.equal(runs.length, 1);
      assert.equal(run.context, agent);
      assert.equal(run.mcp.mcpReq.method, 'tools/call');
      assert.ok(run.mcp.mcpReq.signal instanceof AbortSignal);
      assert.deepStrictEqual(run.mcp.http?.authInfo, authInfo);
    }),
  );

  void it.each(['in memory', 'over HTTP on 2026-07-28'], (connection) =>
    it(`holds the signal that aborts when the client cancels the call, ${connection}`, async (t) => {
      await using resources = new AsyncDisposableStack();
      const running = Promise.withResolvers<AbortSignal>();
      const aborted = Promise.withResolvers<undefined>();
      const exportTickets = new McpServerTool({
        name: 'export_tickets',
        access: signedIn,
        handler: async (_input, { mcp }) => {
          const { signal } = mcp.mcpReq;
          signal.addEventListener('abort', () => {
            aborted.resolve(undefined);
          });
          running.resolve(signal);
          await untilAborted(aborted.promise, t.signal);
          return { content: [] };
        },
      });
      const primitives = new McpServerPrimitives([exportTickets]);
      const build = () => {
        const server = new McpServer({ name: 'support', version: '1.0.0' });
        primitives.registerAll(server, agent);
        return server;
      };
      const http = connection !== 'in memory';
      const client = new Client(
        { name: 'host', version: '1.0.0' },
        {
          versionNegotiation: { mode: http ? { pin: '2026-07-28' } : 'legacy' },
        },
      );
      if (http) {
        const handler = createMcpHandler(build, {
          legacy: 'stateless',
          responseMode: 'json',
        });
        resources.defer(() => handler.close());
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://support.test/mcp'),
            {
              fetch: (input, init) => handler.fetch(new Request(input, init)),
            },
          ),
        );
      } else {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await build().connect(serverSide);
        await client.connect(clientSide);
      }
      resources.defer(() => client.close());
      const cancellation = new AbortController();

      const cancelled = assert.rejects(
        client.callTool(
          { name: 'export_tickets' },
          { signal: cancellation.signal },
        ),
        /the user stopped the export/,
      );
      const signal = await untilAborted(running.promise, t.signal);
      const abortedBefore = signal.aborted;
      cancellation.abort(new Error('the user stopped the export'));
      await cancelled;
      await untilAborted(aborted.promise, t.signal);

      assert.equal(abortedBefore, false);
      assert.equal(signal.aborted, true);
    }),
  );

  it('without an inputSchema gets undefined as input, and the context second', async () => {
    await using resources = new AsyncDisposableStack();
    const inputs: undefined[] = [];
    const whoami = new McpServerTool({
      name: 'whoami',
      access: signedIn,
      handler: (input, { context, mcp }) => {
        inputs.push(input);
        return {
          content: [
            {
              type: 'text',
              text: `${context.user.email} ${mcp.mcpReq.method}`,
            },
          ],
        };
      },
    });
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    new McpServerPrimitives([whoami]).registerAll(server, agent);
    await server.connect(serverSide);
    await client.connect(clientSide);

    const answer = await client.callTool({
      name: 'whoami',
      arguments: { ignored: true },
    });

    assert.deepStrictEqual(inputs, [undefined]);
    assert.deepStrictEqual(answer.content, [
      { type: 'text', text: 'agent@example.test tools/call' },
    ]);
  });
});
