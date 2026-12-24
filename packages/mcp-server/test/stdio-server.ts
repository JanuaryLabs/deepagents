import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

import {
  McpServerPrimitives,
  McpServerPrompt,
  McpServerResource,
  McpServerTool,
} from '@deepagents/mcp-server';

type Context = { email: string; staff: boolean };
type StaffContext = Context & { staff: true };

const signedIn = (context: Context): context is Context =>
  context.email.includes('@');
const staff = (context: Context): context is StaffContext => context.staff;

const findTicket = new McpServerTool({
  name: 'find_ticket',
  access: signedIn,
  inputSchema: z.object({ id: z.string() }),
  handler: ({ id }, { context }) => ({
    content: [{ type: 'text', text: `Ticket ${id} for ${context.email}` }],
  }),
});
const closeTicket = new McpServerTool({
  name: 'close_ticket',
  access: staff,
  handler: () => ({ content: [{ type: 'text', text: 'closed' }] }),
});
const replyToTicket = new McpServerPrompt({
  name: 'reply_to_ticket',
  access: signedIn,
  argsSchema: z.object({ id: z.string() }),
  handler: ({ id }, { context }) => ({
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: `Reply to ${id} as ${context.email}` },
      },
    ],
  }),
});
const openingHours = new McpServerResource({
  name: 'opening_hours',
  uri: 'support://opening-hours',
  access: signedIn,
  handler: (uri) => ({ contents: [{ uri: uri.href, text: '9 to 5' }] }),
});

const server = new McpServer({ name: 'support', version: '1.0.0' });
new McpServerPrimitives([
  findTicket,
  closeTicket,
  replyToTicket,
  openingHours,
]).registerAll(server, { email: 'visitor@example.test', staff: false });
await server.connect(new StdioServerTransport());
