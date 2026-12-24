import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import path from 'node:path';

describe('over stdio', () => {
  it('lists and serves a tool, a prompt and a resource from a child process, without the tool the caller is not admitted to', async () => {
    await using resources = new AsyncDisposableStack();
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.join(import.meta.dirname, 'stdio-server.ts')],
      }),
    );

    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    const listed = await client.listResources();
    const { content } = await client.callTool({
      name: 'find_ticket',
      arguments: { id: '7' },
    });
    const { messages } = await client.getPrompt({
      name: 'reply_to_ticket',
      arguments: { id: '7' },
    });
    const { contents } = await client.readResource({
      uri: 'support://opening-hours',
    });
    await assert.rejects(client.callTool({ name: 'close_ticket' }), {
      code: -32602,
      message: /close_ticket not found/,
    });

    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ['find_ticket'],
    );
    assert.deepStrictEqual(
      prompts.map(({ name }) => name),
      ['reply_to_ticket'],
    );
    assert.deepStrictEqual(
      listed.resources.map(({ uri }) => uri),
      ['support://opening-hours'],
    );
    assert.deepStrictEqual(content, [
      { type: 'text', text: 'Ticket 7 for visitor@example.test' },
    ]);
    assert.deepStrictEqual(messages, [
      {
        role: 'user',
        content: { type: 'text', text: 'Reply to 7 as visitor@example.test' },
      },
    ]);
    assert.deepStrictEqual(contents, [
      { uri: 'support://opening-hours', text: '9 to 5' },
    ]);
  });
});
