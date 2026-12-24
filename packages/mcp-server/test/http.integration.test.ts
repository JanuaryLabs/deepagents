import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  type ServerContext,
  createMcpHandler,
  requireScopes,
} from '@modelcontextprotocol/server';
import { untilAborted } from '@zukhruf/async';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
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

  void it.each(['2025-11-25', '2026-07-28'], (revision) =>
    it(`gives a prompt and a resource the SDK's own context as mcp, beside the host's values, on ${revision}`, async () => {
      await using resources = new AsyncDisposableStack();
      const authInfo = {
        token: 'token-of-the-agent',
        clientId: 'desk',
        scopes: ['tickets:read'],
      };
      const agent = { email: 'agent@example.test' };
      const runs: { context: Context; mcp: ServerContext }[] = [];
      const primitives = new McpServerPrimitives([
        new McpServerPrompt({
          name: 'reply_to_ticket',
          access: signedIn,
          handler: (_args, { context, mcp }) => {
            runs.push({ context, mcp });
            return { messages: [] };
          },
        }),
        new McpServerResource({
          name: 'opening_hours',
          uri: 'support://opening-hours',
          access: signedIn,
          handler: (_uri, { context, mcp }) => {
            runs.push({ context, mcp });
            return { contents: [] };
          },
        }),
      ]);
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

      await client.getPrompt({ name: 'reply_to_ticket' });
      await client.readResource({ uri: 'support://opening-hours' });

      assert.deepStrictEqual(
        runs.map(({ mcp }) => mcp.mcpReq.method),
        ['prompts/get', 'resources/read'],
      );
      for (const { context, mcp } of runs) {
        assert.equal(context, agent);
        assert.ok(mcp.mcpReq.signal instanceof AbortSignal);
        assert.deepStrictEqual(mcp.http?.authInfo, authInfo);
      }
    }),
  );

  it('aborts the signal a prompt and a resource hold when a 2026-07-28 client cancels', async (t) => {
    await using resources = new AsyncDisposableStack();
    const running = {
      prompt: Promise.withResolvers<AbortSignal>(),
      resource: Promise.withResolvers<AbortSignal>(),
    };
    const never = Promise.withResolvers<undefined>();
    const primitives = new McpServerPrimitives([
      new McpServerPrompt({
        name: 'reply_to_ticket',
        access: signedIn,
        handler: async (_args, { mcp }) => {
          running.prompt.resolve(mcp.mcpReq.signal);
          await untilAborted(never.promise, mcp.mcpReq.signal);
          return { messages: [] };
        },
      }),
      new McpServerResource({
        name: 'opening_hours',
        uri: 'support://opening-hours',
        access: signedIn,
        handler: async (_uri, { mcp }) => {
          running.resource.resolve(mcp.mcpReq.signal);
          await untilAborted(never.promise, mcp.mcpReq.signal);
          return { contents: [] };
        },
      }),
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
    const client = new Client(
      { name: 'host', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    resources.defer(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
        fetch: (input, init) => handler.fetch(new Request(input, init)),
      }),
    );
    const cancellation = new AbortController();
    const options = { signal: cancellation.signal };

    const cancelled = Promise.all([
      assert.rejects(
        client.getPrompt({ name: 'reply_to_ticket' }, options),
        /the user left/,
      ),
      assert.rejects(
        client.readResource({ uri: 'support://opening-hours' }, options),
        /the user left/,
      ),
    ]);
    const signals = await untilAborted(
      Promise.all([running.prompt.promise, running.resource.promise]),
      t.signal,
    );
    const abortedBefore = signals.map(({ aborted }) => aborted);
    cancellation.abort(new Error('the user left'));
    await cancelled;
    for (const signal of signals) {
      if (!signal.aborted) {
        await once(signal, 'abort', { signal: t.signal });
      }
    }

    assert.deepStrictEqual(abortedBefore, [false, false]);
    assert.deepStrictEqual(
      signals.map(({ aborted }) => aborted),
      [true, true],
    );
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

  it('keeps a primitive of each kind with a scopeChallenge in its list, and answers its use without the scope with HTTP 403 and no report', async () => {
    await using resources = new AsyncDisposableStack();
    const ranFor: string[] = [];
    const reports: string[] = [];
    const scopeChallenge = requireScopes('tickets:write');
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: signedIn,
      scopeChallenge,
      handler: (_input, { context }) => {
        ranFor.push(context.email);
        return { content: [{ type: 'text', text: 'closed' }] };
      },
    });
    const explainClosing = new McpServerPrompt({
      name: 'explain_closing',
      access: signedIn,
      scopeChallenge,
      handler: (_args, { context }) => {
        ranFor.push(context.email);
        return { messages: [] };
      },
    });
    const auditLog = new McpServerResource({
      name: 'audit_log',
      uri: 'support://audit-log',
      access: signedIn,
      scopeChallenge,
      handler: (_uri, { context }) => {
        ranFor.push(context.email);
        return { contents: [] };
      },
    });
    const primitives = new McpServerPrimitives(
      [closeTicket, explainClosing, auditLog],
      {
        observe: {
          clock: globalThis,
          observers: [
            ({ name }) => {
              reports.push(`${name} start`);
              return ({ outcome }) => {
                reports.push(`${name} ${outcome}`);
              };
            },
          ],
        },
      },
    );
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
    const { prompts } = await reader.client.listPrompts();
    const listed = await reader.client.listResources();
    const listResponses = reader.responses.length;
    const refusal = { name: 'InsufficientScopeError' };
    await assert.rejects(
      reader.client.callTool({ name: 'close_ticket' }),
      refusal,
    );
    await assert.rejects(
      reader.client.getPrompt({ name: 'explain_closing' }),
      refusal,
    );
    await assert.rejects(
      reader.client.readResource({ uri: 'support://audit-log' }),
      refusal,
    );
    const reportsOfRefusedCalls = reports.length;
    const closed = await writer.client.callTool({ name: 'close_ticket' });
    await writer.client.getPrompt({ name: 'explain_closing' });
    await writer.client.readResource({ uri: 'support://audit-log' });

    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ['close_ticket'],
    );
    assert.deepStrictEqual(
      prompts.map(({ name }) => name),
      ['explain_closing'],
    );
    assert.deepStrictEqual(
      listed.resources.map(({ name }) => name),
      ['audit_log'],
    );
    const refusals = reader.responses.slice(listResponses);
    assert.deepStrictEqual(
      refusals.map(({ status }) => status),
      [403, 403, 403],
    );
    for (const { headers } of refusals) {
      assert.match(
        headers.get('www-authenticate') ?? '',
        /insufficient_scope.*tickets:write/,
      );
    }
    assert.equal(reportsOfRefusedCalls, 0);
    assert.deepStrictEqual(reports, [
      'close_ticket start',
      'close_ticket success',
      'explain_closing start',
      'explain_closing success',
      'audit_log start',
      'audit_log success',
    ]);
    assert.deepStrictEqual(closed.content, [{ type: 'text', text: 'closed' }]);
    const writerEmail = 'writer@example.test';
    assert.deepStrictEqual(ranFor, [writerEmail, writerEmail, writerEmail]);
  });
});
