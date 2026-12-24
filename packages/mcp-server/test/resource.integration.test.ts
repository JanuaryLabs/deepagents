import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import { McpServerPrimitives, McpServerResource } from '@deepagents/mcp-server';

type Context = { team: string; user?: { email: string } };
type SignedInContext = Context & { user: { email: string } };

const signedIn = (context: Context): context is SignedInContext =>
  context.user !== undefined;

const agent: Context = { team: 'desk', user: { email: 'agent@example.test' } };

describe('a resource', () => {
  it('is described to each caller from the context its rule admitted', async () => {
    await using resources = new AsyncDisposableStack();
    const openingHours = new McpServerResource({
      name: 'opening_hours',
      uri: 'support://opening-hours',
      access: signedIn,
      description: ({ team, user }) =>
        `The hours of ${team}, for ${user.email}.`,
      handler: () => ({ contents: [] }),
    });
    const primitives = new McpServerPrimitives([openingHours]);
    const describeTo = async (context: Context) => {
      const server = new McpServer({ name: 'support', version: '1.0.0' });
      const client = new Client({ name: 'host', version: '1.0.0' });
      resources.defer(() => client.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      primitives.registerAll(server, context);
      await server.connect(serverSide);
      await client.connect(clientSide);
      const listed = await client.listResources();
      return listed.resources.map(({ description }) => description);
    };

    const agentSees = await describeTo(agent);
    const sellerSees = await describeTo({
      team: 'sales',
      user: { email: 'seller@example.test' },
    });

    assert.deepStrictEqual(agentSees, [
      'The hours of desk, for agent@example.test.',
    ]);
    assert.deepStrictEqual(sellerSees, [
      'The hours of sales, for seller@example.test.',
    ]);
  });

  it('is listed with the SDK fields it was given, and is read from the URL of the request and the context', async () => {
    await using resources = new AsyncDisposableStack();
    const fields = {
      title: 'Opening hours',
      description: 'When the desk answers.',
      mimeType: 'text/plain',
      annotations: { priority: 1 },
      icons: [{ src: 'https://support.test/clock.png', mimeType: 'image/png' }],
      _meta: { 'support.test/team': 'desk' },
    };
    const urls: URL[] = [];
    const openingHours = new McpServerResource({
      name: 'opening_hours',
      uri: 'support://opening-hours',
      access: signedIn,
      ...fields,
      handler: (uri, { context, mcp }) => {
        urls.push(uri);
        return {
          contents: [
            {
              uri: uri.href,
              text: `9:00 to 17:00 for ${context.user.email}, ${mcp.mcpReq.method}`,
            },
          ],
        };
      },
    });
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    new McpServerPrimitives([openingHours]).registerAll(server, agent);
    await server.connect(serverSide);
    await client.connect(clientSide);

    const listed = await client.listResources();
    const { contents } = await client.readResource({
      uri: 'SUPPORT://opening-hours',
    });

    assert.deepStrictEqual(listed.resources, [
      { uri: 'support://opening-hours', name: 'opening_hours', ...fields },
    ]);
    assert.deepStrictEqual(urls, [new URL('support://opening-hours')]);
    assert.deepStrictEqual(contents, [
      {
        uri: 'support://opening-hours',
        text: '9:00 to 17:00 for agent@example.test, resources/read',
      },
    ]);
  });

  it('is read with the cacheHint it was given', async () => {
    await using resources = new AsyncDisposableStack();
    const openingHours = new McpServerResource({
      name: 'opening_hours',
      uri: 'support://opening-hours',
      access: signedIn,
      cacheHint: { ttlMs: 60_000, cacheScope: 'public' },
      handler: (uri) => ({ contents: [{ uri: uri.href, text: '9 to 5' }] }),
    });
    const primitives = new McpServerPrimitives([openingHours]);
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
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    resources.defer(() => client.close());
    const bodies: unknown[] = [];
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
        fetch: async (input, init) => {
          const response = await handler.fetch(new Request(input, init));
          bodies.push(await response.clone().json());
          return response;
        },
      }),
    );

    await client.readResource({ uri: 'support://opening-hours' });

    assert.partialDeepStrictEqual(bodies.at(-1), {
      result: {
        contents: [{ uri: 'support://opening-hours', text: '9 to 5' }],
        ttlMs: 60_000,
        cacheScope: 'public',
      },
    });
  });
});
