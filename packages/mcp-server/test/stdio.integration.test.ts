import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';

describe('over stdio', () => {
  it('lists and serves a tool, a prompt and a resource from a child process, without the tool the caller is not admitted to, and reports each run', async () => {
    await using resources = new AsyncDisposableStack();
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(import.meta.dirname, 'stdio-server.ts')],
      stderr: 'pipe',
    });
    assert.ok(transport.stderr instanceof Readable);
    const written = text(transport.stderr);
    await client.connect(transport);

    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    const listed = await client.listResources();
    const { content } = await client.callTool({
      name: 'find_ticket',
      arguments: { id: '7' },
    });
    const moved = await client.callTool({ name: 'move_ticket' });
    const exported = await client.callTool({ name: 'export_tickets' });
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
    await client.close();
    const reports = await written;

    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ['find_ticket', 'move_ticket', 'export_tickets'],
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
    assert.equal(moved.isError, true);
    assert.deepStrictEqual(exported, {
      isError: true,
      content: [{ type: 'text', text: 'the database is down' }],
    });
    assert.deepStrictEqual(reports.trimEnd().split('\n'), [
      'tool find_ticket success',
      'tool move_ticket tool_error',
      'tool export_tickets error',
      'prompt reply_to_ticket success',
      'resource opening_hours success',
    ]);
  });
});
