import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  createMcpHandler,
  requireScopes,
} from '@modelcontextprotocol/server';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  McpServerPrimitives,
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type Context = { email: string };

const signedIn = (context: Context): context is Context =>
  context.email.includes('@');

describe('over createMcpHandler', () => {
  it('serves a 2025-11-25 and a 2026-07-28 client from one set', async () => {
    await using resources = new AsyncDisposableStack();
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: signedIn,
      inputSchema: z.object({ id: z.string() }),
      handler: ({ id }, { context }) => ({
        content: [{ type: 'text', text: `Ticket ${id} for ${context.email}` }],
      }),
    });
    const replyToTicket = new McpServerPrompt({
      name: 'reply_to_ticket',
      access: signedIn,
      argsSchema: z.object({ id: z.string() }),
      handler: ({ id }, { context }) => ({
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Reply to ${id} as ${context.email}`,
            },
          },
        ],
      }),
    });
    const openingHours = new McpServerResource({
      name: 'opening_hours',
      uri: 'support://opening-hours',
      access: signedIn,
      handler: (uri, { context }) => ({
        contents: [{ uri: uri.href, text: `9 to 5 for ${context.email}` }],
      }),
    });
    const primitives = new McpServerPrimitives([
      findTicket,
      replyToTicket,
      openingHours,
    ]);
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: 'support', version: '1.0.0' });
        primitives.registerAll(server, { email: 'agent@example.test' });
        return server;
      },
      { legacy: 'stateless', responseMode: 'json' },
    );
    resources.defer(() => handler.close());
    const use = async (mode: 'legacy' | 'auto') => {
      const client = new Client(
        { name: 'host', version: '1.0.0' },
        { versionNegotiation: { mode } },
      );
      resources.defer(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
          fetch: (input, init) => handler.fetch(new Request(input, init)),
        }),
      );
      const { tools } = await client.listTools();
      const { content } = await client.callTool({
        name: 'find_ticket',
        arguments: { id: '7' },
      });
      const { prompts } = await client.listPrompts();
      const { messages } = await client.getPrompt({
        name: 'reply_to_ticket',
        arguments: { id: '7' },
      });
      const listed = await client.listResources();
      const { contents } = await client.readResource({
        uri: 'support://opening-hours',
      });
      return {
        revision: client.getNegotiatedProtocolVersion(),
        tools: tools.map(({ name }) => name),
        content,
        prompts: prompts.map(({ name }) => name),
        messages,
        resources: listed.resources.map(({ uri }) => uri),
        contents,
      };
    };

    const [legacy, modern] = await Promise.all([use('legacy'), use('auto')]);

    const served = {
      tools: ['find_ticket'],
      content: [{ type: 'text', text: 'Ticket 7 for agent@example.test' }],
      prompts: ['reply_to_ticket'],
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: 'Reply to 7 as agent@example.test' },
        },
      ],
      resources: ['support://opening-hours'],
      contents: [
        {
          uri: 'support://opening-hours',
          text: '9 to 5 for agent@example.test',
        },
      ],
    };
    assert.deepStrictEqual(legacy, { revision: '2025-11-25', ...served });
    assert.deepStrictEqual(modern, { revision: '2026-07-28', ...served });
  });

  it("leaves the SDK's default cache hint on a list that differs by caller", async () => {
    await using resources = new AsyncDisposableStack();
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: signedIn,
      handler: () => ({ content: [] }),
    });
    const primitives = new McpServerPrimitives([findTicket]);
    const listFor = async (email: string) => {
      const handler = createMcpHandler(
        () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          primitives.registerAll(server, { email });
          return server;
        },
        { legacy: 'stateless', responseMode: 'json' },
      );
      resources.defer(() => handler.close());
      const client = new Client(
        { name: 'host', version: '1.0.0' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      );
      resources.defer(() => client.close());
      const bodies: string[] = [];
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
          fetch: async (input, init) => {
            const response = await handler.fetch(new Request(input, init));
            bodies.push(await response.clone().text());
            return response;
          },
        }),
      );
      bodies.length = 0;
      await client.listTools();
      return z
        .tuple([
          z.object({
            result: z.object({
              tools: z.array(z.object({ name: z.string() })),
              ttlMs: z.unknown(),
              cacheScope: z.unknown(),
            }),
          }),
        ])
        .parse(bodies.map((body): unknown => JSON.parse(body)))[0].result;
    };

    const admitted = await listFor('agent@example.test');
    const refused = await listFor('nobody');

    const hint = { ttlMs: 0, cacheScope: 'private' };
    assert.deepStrictEqual(admitted, {
      tools: [{ name: 'find_ticket' }],
      ...hint,
    });
    assert.deepStrictEqual(refused, { tools: [], ...hint });
  });

  it('keeps a tool with a scopeChallenge in the list and answers its call with HTTP 403 without the scope', async () => {
    await using resources = new AsyncDisposableStack();
    const closedFor: string[] = [];
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: signedIn,
      scopeChallenge: requireScopes('tickets:write'),
      handler: (_input, { context }) => {
        closedFor.push(context.email);
        return { content: [{ type: 'text', text: 'closed' }] };
      },
    });
    const primitives = new McpServerPrimitives([closeTicket]);
    const handler = createMcpHandler(
      ({ authInfo }) => {
        assert.ok(authInfo);
        const server = new McpServer({ name: 'support', version: '1.0.0' });
        primitives.registerAll(server, { email: authInfo.clientId });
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
      const responses: Response[] = [];
      await client.connect(
        new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
          fetch: async (input, init) => {
            const response = await handler.fetch(new Request(input, init), {
              authInfo,
            });
            responses.push(response);
            return response;
          },
        }),
      );
      return { client, responses };
    };
    const reader = await signIn('reader@example.test', ['tickets:read']);
    const writer = await signIn('writer@example.test', ['tickets:write']);

    const { tools } = await reader.client.listTools();
    await assert.rejects(reader.client.callTool({ name: 'close_ticket' }), {
      name: 'InsufficientScopeError',
    });
    const closed = await writer.client.callTool({ name: 'close_ticket' });

    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ['close_ticket'],
    );
    const refusal = reader.responses.at(-1);
    assert.equal(refusal?.status, 403);
    assert.match(
      refusal.headers.get('www-authenticate') ?? '',
      /insufficient_scope.*tickets:write/,
    );
    assert.deepStrictEqual(closed.content, [{ type: 'text', text: 'closed' }]);
    assert.deepStrictEqual(closedFor, ['writer@example.test']);
  });
});
