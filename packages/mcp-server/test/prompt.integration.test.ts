import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { z } from 'zod';

import { McpServerPrimitives, McpServerPrompt } from '@deepagents/mcp-server';

type Context = { team: string; user?: { email: string } };
type SignedInContext = Context & { user: { email: string } };

const signedIn = (context: Context): context is SignedInContext =>
  context.user !== undefined;

const agent: Context = { team: 'desk', user: { email: 'agent@example.test' } };

describe('a prompt', () => {
  it('is described to each caller from the context its rule admitted', async () => {
    await using resources = new AsyncDisposableStack();
    const replyToTicket = new McpServerPrompt({
      name: 'reply_to_ticket',
      access: signedIn,
      description: ({ team, user }) =>
        `Write a reply as ${user.email} of ${team}.`,
      handler: () => ({ messages: [] }),
    });
    const primitives = new McpServerPrimitives([replyToTicket]);
    const describeTo = async (context: Context) => {
      const server = new McpServer({ name: 'support', version: '1.0.0' });
      const client = new Client({ name: 'host', version: '1.0.0' });
      resources.defer(() => client.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      primitives.registerAll(server, context);
      await server.connect(serverSide);
      await client.connect(clientSide);
      const { prompts } = await client.listPrompts();
      return prompts.map(({ description }) => description);
    };

    const agentSees = await describeTo(agent);
    const sellerSees = await describeTo({
      team: 'sales',
      user: { email: 'seller@example.test' },
    });

    assert.deepStrictEqual(agentSees, [
      'Write a reply as agent@example.test of desk.',
    ]);
    assert.deepStrictEqual(sellerSees, [
      'Write a reply as seller@example.test of sales.',
    ]);
  });

  it('is listed with the SDK fields it was given, and writes its messages from its parsed arguments and the context', async () => {
    await using resources = new AsyncDisposableStack();
    const fields = {
      title: 'Reply to a ticket',
      description: 'Write a reply to a ticket.',
      icons: [{ src: 'https://support.test/reply.png', mimeType: 'image/png' }],
      _meta: { 'support.test/team': 'desk' },
    };
    const replyToTicket = new McpServerPrompt({
      name: 'reply_to_ticket',
      access: signedIn,
      ...fields,
      argsSchema: z.object({
        id: z.string().trim().describe('The ticket number'),
        tone: z.string().optional().describe('How it sounds'),
      }),
      handler: ({ id, tone = 'friendly' }, { context, mcp }) => ({
        description: mcp.mcpReq.method,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Write a ${tone} reply to ticket ${id}, signed ${context.user.email}.`,
            },
          },
        ],
      }),
    });
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    new McpServerPrimitives([replyToTicket]).registerAll(server, agent);
    await server.connect(serverSide);
    await client.connect(clientSide);

    const { prompts } = await client.listPrompts();
    const answer = await client.getPrompt({
      name: 'reply_to_ticket',
      arguments: { id: ' 7 ' },
    });
    await assert.rejects(client.getPrompt({ name: 'reply_to_ticket' }), {
      code: -32602,
    });

    const [listed] = prompts;
    assert.equal(prompts.length, 1);
    assert.partialDeepStrictEqual(listed, {
      name: 'reply_to_ticket',
      ...fields,
    });
    assert.deepStrictEqual(listed.arguments, [
      { name: 'id', description: 'The ticket number', required: true },
      { name: 'tone', description: 'How it sounds', required: false },
    ]);
    assert.partialDeepStrictEqual(answer, {
      description: 'prompts/get',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Write a friendly reply to ticket 7, signed agent@example.test.',
          },
        },
      ],
    });
  });

  it('without an argsSchema gets undefined as its arguments, and the context second', async () => {
    await using resources = new AsyncDisposableStack();
    const received: undefined[] = [];
    const introduceMe = new McpServerPrompt({
      name: 'introduce_me',
      title: 'Introduce me',
      access: signedIn,
      handler: (args, { context, mcp }) => {
        received.push(args);
        return {
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `${context.user.email} ${mcp.mcpReq.method}`,
              },
            },
          ],
        };
      },
    });
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    new McpServerPrimitives([introduceMe]).registerAll(server, agent);
    await server.connect(serverSide);
    await client.connect(clientSide);

    const { prompts } = await client.listPrompts();
    const answer = await client.getPrompt({
      name: 'introduce_me',
      arguments: { ignored: 'true' },
    });

    assert.deepStrictEqual(
      prompts.map(({ title }) => title),
      ['Introduce me'],
    );
    assert.deepStrictEqual(received, [undefined]);
    assert.deepStrictEqual(answer.messages, [
      {
        role: 'user',
        content: { type: 'text', text: 'agent@example.test prompts/get' },
      },
    ]);
  });
});
