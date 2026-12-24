import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  RESOURCE_MIME_TYPE,
  RESOURCE_URI_META_KEY,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  McpServerPrimitives,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type Context = { email: string };

const signedIn = (context: Context): context is Context =>
  context.email.includes('@');

describe('an MCP App', () => {
  void it.each(['2025-11-25', '2026-07-28'], (revision) =>
    it(`has a tool listed byte for byte as registerAppTool lists it, and a view with the MCP Apps MIME type, on ${revision}`, async () => {
      await using resources = new AsyncDisposableStack();
      const resourceUri = 'ui://support/ticket.html';
      const inputSchema = z.object({ id: z.string() });
      const html = '<!doctype html><title>Ticket</title>';
      const primitives = new McpServerPrimitives([
        new McpServerTool({
          name: 'show_ticket',
          title: 'Show a ticket',
          description: 'Show a ticket in its view.',
          access: signedIn,
          inputSchema,
          _meta: { ui: { resourceUri }, [RESOURCE_URI_META_KEY]: resourceUri },
          handler: ({ id }) => ({
            content: [{ type: 'text', text: `Ticket ${id}` }],
          }),
        }),
        new McpServerResource({
          name: 'ticket_view',
          uri: resourceUri,
          access: signedIn,
          mimeType: RESOURCE_MIME_TYPE,
          handler: (uri) => ({
            contents: [
              { uri: uri.href, mimeType: RESOURCE_MIME_TYPE, text: html },
            ],
          }),
        }),
      ]);
      const connect = async (register: (server: McpServer) => void) => {
        const handler = createMcpHandler(
          () => {
            const server = new McpServer({ name: 'support', version: '1.0.0' });
            register(server);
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
        const bodies: string[] = [];
        await client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://support.test/mcp'),
            {
              fetch: async (input, init) => {
                const response = await handler.fetch(new Request(input, init));
                bodies.push(await response.clone().text());
                return response;
              },
            },
          ),
        );
        return { client, bodies };
      };

      const ours = await connect((server) => {
        primitives.registerAll(server, { email: 'agent@example.test' });
      });
      const theirs = await connect((server) => {
        registerAppTool(
          server,
          'show_ticket',
          {
            title: 'Show a ticket',
            description: 'Show a ticket in its view.',
            inputSchema,
            _meta: { ui: { resourceUri } },
          },
          ({ id }) => ({ content: [{ type: 'text', text: `Ticket ${id}` }] }),
        );
      });
      await ours.client.listTools();
      await theirs.client.listTools();
      const oursListed = ours.bodies.at(-1);
      const theirsListed = theirs.bodies.at(-1);
      const listed = await ours.client.listResources();
      const { contents } = await ours.client.readResource({ uri: resourceUri });

      assert.match(oursListed ?? '', /"name":"show_ticket"/);
      assert.equal(oursListed, theirsListed);
      assert.deepStrictEqual(listed.resources, [
        {
          uri: resourceUri,
          name: 'ticket_view',
          mimeType: 'text/html;profile=mcp-app',
        },
      ]);
      assert.deepStrictEqual(contents, [
        { uri: resourceUri, mimeType: 'text/html;profile=mcp-app', text: html },
      ]);
    }),
  );
});
