import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import {
  McpDuplicatePrimitiveError,
  McpServerPrimitives,
  McpServerTool,
} from '@deepagents/mcp-server';

describe('duplicate primitives', () => {
  it('refuses two tools with one name when the set is built', () => {
    type Context = { role: 'staff' | 'guest' };
    type StaffContext = { role: 'staff' };
    type GuestContext = { role: 'guest' };
    const staff = (context: Context): context is StaffContext =>
      context.role === 'staff';
    const guest = (context: Context): context is GuestContext =>
      context.role === 'guest';
    const first = new McpServerTool({
      name: 'find_ticket',
      access: staff,
      handler: () => ({ content: [{ type: 'text', text: 'first' }] }),
    });
    const second = new McpServerTool({
      name: 'find_ticket',
      access: guest,
      handler: () => ({ content: [{ type: 'text', text: 'second' }] }),
    });
    const other = new McpServerTool({
      name: 'close_ticket',
      access: staff,
      handler: () => ({ content: [{ type: 'text', text: 'other' }] }),
    });

    assert.throws(
      () => new McpServerPrimitives([first, other, second]),
      (error) => {
        assert.ok(error instanceof McpDuplicatePrimitiveError);
        assert.equal(error.name, 'McpDuplicatePrimitiveError');
        assert.match(error.message, /tool/);
        assert.match(error.message, /find_ticket/);
        return true;
      },
    );
    new McpServerPrimitives([first, other]);
  });
});
