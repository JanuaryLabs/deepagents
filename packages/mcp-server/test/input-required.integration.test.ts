import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  type ServerContext,
  acceptedContent,
  createMcpHandler,
  inputRequired,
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

const reasonSchema = z.object({ reason: z.string() });

/** Serves the set to a 2026-07-28 client that answers each request for input with a reason. */
async function connect(
  resources: AsyncDisposableStack,
  primitives: McpServerPrimitives<Context>,
) {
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
    {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    },
  );
  resources.defer(() => client.close());
  const asked: string[] = [];
  client.setRequestHandler('elicitation/create', ({ params }) => {
    asked.push(params.message);
    return { action: 'accept', content: { reason: 'solved' } };
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://support.test/mcp'), {
      fetch: (input, init) => handler.fetch(new Request(input, init)),
    }),
  );
  return { client, asked };
}

/** The user's answer, or `undefined` on the first run. */
const reasonGiven = ({ mcpReq }: ServerContext) =>
  acceptedContent(mcpReq.inputResponses, 'why', reasonSchema)?.reason;

const askWhy = (message: string) =>
  inputRequired({
    inputRequests: {
      why: inputRequired.elicit({ message, requestedSchema: reasonSchema }),
    },
  });

describe('a handler that asks the user', () => {
  it('of a tool runs again with the answer and the same input and context', async () => {
    await using resources = new AsyncDisposableStack();
    const runs: { id: string; email: string; reason: string | undefined }[] =
      [];
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: signedIn,
      inputSchema: z.object({ id: z.string() }),
      handler: ({ id }, { context, mcp }) => {
        const reason = reasonGiven(mcp);
        runs.push({ id, email: context.email, reason });
        return reason === undefined
          ? askWhy(`Why close ticket ${id}?`)
          : { content: [{ type: 'text', text: `Closed ${id}: ${reason}` }] };
      },
    });
    const { client, asked } = await connect(
      resources,
      new McpServerPrimitives([closeTicket]),
    );

    const { content } = await client.callTool({
      name: 'close_ticket',
      arguments: { id: '7' },
    });

    assert.deepStrictEqual(asked, ['Why close ticket 7?']);
    assert.deepStrictEqual(runs, [
      { id: '7', email: 'agent@example.test', reason: undefined },
      { id: '7', email: 'agent@example.test', reason: 'solved' },
    ]);
    assert.deepStrictEqual(content, [
      { type: 'text', text: 'Closed 7: solved' },
    ]);
  });

  it('of a prompt and of a resource runs again with the answer and the same input and context', async () => {
    await using resources = new AsyncDisposableStack();
    const runs: { input: string; email: string; reason: string | undefined }[] =
      [];
    const explainClosing = new McpServerPrompt({
      name: 'explain_closing',
      access: signedIn,
      argsSchema: z.object({ id: z.string() }),
      handler: ({ id }, { context, mcp }) => {
        const reason = reasonGiven(mcp);
        runs.push({ input: id, email: context.email, reason });
        return reason === undefined
          ? askWhy('Why explain?')
          : {
              messages: [
                { role: 'user', content: { type: 'text', text: reason } },
              ],
            };
      },
    });
    const auditLog = new McpServerResource({
      name: 'audit_log',
      uri: 'support://audit-log',
      access: signedIn,
      handler: (uri, { context, mcp }) => {
        const reason = reasonGiven(mcp);
        runs.push({ input: uri.href, email: context.email, reason });
        return reason === undefined
          ? askWhy('Why read the log?')
          : { contents: [{ uri: uri.href, text: reason }] };
      },
    });
    const { client, asked } = await connect(
      resources,
      new McpServerPrimitives([explainClosing, auditLog]),
    );

    const { messages } = await client.getPrompt({
      name: 'explain_closing',
      arguments: { id: '7' },
    });
    const { contents } = await client.readResource({
      uri: 'support://audit-log',
    });

    assert.deepStrictEqual(asked, ['Why explain?', 'Why read the log?']);
    const email = 'agent@example.test';
    assert.deepStrictEqual(runs, [
      { input: '7', email, reason: undefined },
      { input: '7', email, reason: 'solved' },
      { input: 'support://audit-log', email, reason: undefined },
      { input: 'support://audit-log', email, reason: 'solved' },
    ]);
    assert.deepStrictEqual(messages, [
      { role: 'user', content: { type: 'text', text: 'solved' } },
    ]);
    assert.deepStrictEqual(contents, [
      { uri: 'support://audit-log', text: 'solved' },
    ]);
  });

  it('is reported as input_required, and its run after the answer as a second run', async () => {
    await using resources = new AsyncDisposableStack();
    const reports: string[] = [];
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: signedIn,
      handler: (_input, { mcp }) =>
        reasonGiven(mcp) === undefined ? askWhy('Why?') : { content: [] },
    });
    const explainClosing = new McpServerPrompt({
      name: 'explain_closing',
      access: signedIn,
      handler: (_args, { mcp }) =>
        reasonGiven(mcp) === undefined ? askWhy('Why?') : { messages: [] },
    });
    const auditLog = new McpServerResource({
      name: 'audit_log',
      uri: 'support://audit-log',
      access: signedIn,
      handler: (_uri, { mcp }) =>
        reasonGiven(mcp) === undefined ? askWhy('Why?') : { contents: [] },
    });
    const { client } = await connect(
      resources,
      new McpServerPrimitives([closeTicket, explainClosing, auditLog], {
        observe: {
          clock: globalThis,
          observers: [
            ({ kind }) =>
              ({ outcome }) => {
                reports.push(`${kind} ${outcome}`);
              },
          ],
        },
      }),
    );

    await client.callTool({ name: 'close_ticket' });
    await client.getPrompt({ name: 'explain_closing' });
    await client.readResource({ uri: 'support://audit-log' });

    assert.deepStrictEqual(reports, [
      'tool input_required',
      'tool success',
      'prompt input_required',
      'prompt success',
      'resource input_required',
      'resource success',
    ]);
  });
});
