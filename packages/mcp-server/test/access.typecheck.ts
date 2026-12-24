import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  McpServerPrimitives,
  McpServerPrompt,
  McpServerTool,
} from '@deepagents/mcp-server';

type TenantContext = { tenant: string };
type SignedInContext = TenantContext & { user: { email: string } };

const ofTenant = (context: TenantContext): context is TenantContext =>
  context.tenant !== '';
const signedIn = (context: SignedInContext): context is SignedInContext =>
  context.user.email.includes('@');
const ticketId = z.object({ id: z.string() });

declare const server: McpServer;

const openingHours = new McpServerTool({
  name: 'opening_hours',
  access: ofTenant,
  handler: () => ({ content: [] }),
});
const findTicket = new McpServerTool({
  name: 'find_ticket',
  access: signedIn,
  inputSchema: ticketId,
  handler: ({ id }) => ({ content: [{ type: 'text', text: id }] }),
});

export function verifySetIsNotWidenedToASmallerContext(): void {
  const mountForTenant = (primitives: McpServerPrimitives<TenantContext>) => {
    primitives.registerAll(server, { tenant: 'acme' });
  };
  const mountForUser = (primitives: McpServerPrimitives<SignedInContext>) => {
    primitives.registerAll(server, {
      tenant: 'acme',
      user: { email: 'agent@example.test' },
    });
  };
  const forTenant = new McpServerPrimitives([openingHours]);
  const forUser = new McpServerPrimitives([openingHours, findTicket]);

  mountForTenant(forTenant);
  mountForUser(forUser);
  mountForUser(forTenant);
  mountForTenant(
    // @ts-expect-error The rules of this set read a user, which TenantContext lacks.
    forUser,
  );
}

export function verifyNamedInputSchemaIsPassed(): void {
  new McpServerTool<SignedInContext, SignedInContext, typeof ticketId>({
    handler: ({ id }) => ({ content: [{ type: 'text', text: id }] }),
    name: 'find_ticket',
    inputSchema: ticketId,
    access: signedIn,
  });
  new McpServerTool<SignedInContext, SignedInContext>({
    name: 'whoami',
    access: signedIn,
    handler: () => ({ content: [] }),
  });
  new McpServerTool<SignedInContext, SignedInContext, typeof ticketId>(
    // @ts-expect-error The type arguments name an input schema, and the config has none.
    {
      name: 'find_ticket',
      access: signedIn,
      handler: ({ id }) => ({ content: [{ type: 'text', text: id }] }),
    },
  );
}

export function verifyNamedArgsSchemaIsPassed(): void {
  new McpServerPrompt<SignedInContext, SignedInContext, typeof ticketId>({
    handler: ({ id }) => ({
      messages: [{ role: 'user', content: { type: 'text', text: id } }],
    }),
    name: 'reply_to_ticket',
    argsSchema: ticketId,
    access: signedIn,
  });
  new McpServerPrompt<SignedInContext, SignedInContext>({
    name: 'introduce_me',
    access: signedIn,
    handler: () => ({ messages: [] }),
  });
  new McpServerPrompt<SignedInContext, SignedInContext, typeof ticketId>(
    // @ts-expect-error The type arguments name an arguments schema, and the config has none.
    {
      name: 'reply_to_ticket',
      access: signedIn,
      handler: ({ id }) => ({
        messages: [{ role: 'user', content: { type: 'text', text: id } }],
      }),
    },
  );
}
