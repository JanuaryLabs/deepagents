import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { describe, it } from '@testrig/parameterized';
import assert from 'node:assert/strict';

import {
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

const legacy = { revision: '2025-11-25', mode: 'legacy' } as const;
const modern = {
  revision: '2026-07-28',
  mode: { pin: '2026-07-28' },
} as const;

describe('an error a handler throws', () => {
  it('reaches the client word for word from a set without observers', async () => {
    await using resources = new AsyncDisposableStack();
    const fail = () => {
      throw new Error('the database is down');
    };
    const primitives = new McpServerPrimitives([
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
    ]);
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    primitives.registerAll(server, { email: 'agent@example.test' });
    await server.connect(serverSide);
    await client.connect(clientSide);

    const answer = await client.callTool({ name: 'find_ticket' });
    const refusal = {
      name: 'ProtocolError',
      code: -32603,
      message: 'the database is down',
    };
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
  });

  void it.each(
    [
      {
        ...legacy,
        code: ProtocolErrorCode.UrlElicitationRequired,
        clientGets: { code: -32042, message: 'sign in first' },
      },
      {
        ...modern,
        code: ProtocolErrorCode.UrlElicitationRequired,
        clientGets: {
          code: -32603,
          message: /^URL elicitation cannot be signalled by throwing/,
        },
      },
      {
        ...modern,
        code: ProtocolErrorCode.MissingRequiredClientCapability,
        clientGets: { code: -32021, message: 'sign in first' },
      },
    ],
    ({ revision, mode, code, clientGets }) =>
      it(`stays a JSON-RPC error from a tool for the SDK's code ${code} on ${revision}, and is reported as an error`, async () => {
        await using resources = new AsyncDisposableStack();
        const thrown = new ProtocolError(code, 'sign in first');
        const reports: { operation: McpOperation; end: McpOperationEnd }[] = [];
        const primitives = new McpServerPrimitives(
          [
            new McpServerTool({
              name: 'find_ticket',
              access: signedIn,
              handler: () => {
                throw thrown;
              },
            }),
          ],
          {
            observe: {
              clock: { performance: { now: () => 0 } },
              observers: [
                (operation) => (end) => {
                  reports.push({ operation, end });
                },
              ],
            },
          },
        );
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
          { versionNegotiation: { mode } },
        );
        resources.defer(() => client.close());
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://support.test/mcp'),
            {
              fetch: (input, init) => handler.fetch(new Request(input, init)),
            },
          ),
        );

        await assert.rejects(client.callTool({ name: 'find_ticket' }), {
          name: 'ProtocolError',
          ...clientGets,
        });

        assert.equal(reports.length, 1);
        const [{ operation, end }] = reports;
        assert.deepStrictEqual(operation, {
          kind: 'tool',
          name: 'find_ticket',
          input: undefined,
        });
        assert.equal(end.outcome, 'error');
        assert.equal(end.error, thrown);
      }),
  );
});
