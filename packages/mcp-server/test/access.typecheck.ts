import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  type McpObserver,
  type McpOperation,
  type McpOperationEnd,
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

type RequestContext = { tenant: string; user?: { email: string } };
type StaffContext = RequestContext & { user: { email: string } };

const everyone = (context: RequestContext): context is RequestContext =>
  context.tenant !== '';
const staff = (context: RequestContext): context is StaffContext =>
  context.user !== undefined;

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

export function verifyRegisterAllTakesTheContextOfTheSet(): void {
  const primitives = new McpServerPrimitives([openingHours, findTicket]);

  primitives.registerAll(server, {
    tenant: 'acme',
    user: { email: 'agent@example.test' },
  });
  primitives.registerAll(
    server,
    // @ts-expect-error A number is no request context.
    42,
  );
  primitives.registerAll(
    server,
    // @ts-expect-error The rules of this set read a user, which this context lacks.
    { tenant: 'acme' },
  );
}

export function verifySetHasOneContext(): void {
  const payInvoice = new McpServerTool({
    name: 'pay_invoice',
    access: (context: { invoices: number }): context is { invoices: number } =>
      context.invoices > 0,
    handler: () => ({ content: [] }),
  });

  new McpServerPrimitives([findTicket, openingHours]);
  // @ts-expect-error No context fits both rules: one reads a user, and the other one invoices.
  new McpServerPrimitives([findTicket, payInvoice]);
}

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

export function verifyHandlerGetsTheAdmittedContext(): void {
  new McpServerTool({
    name: 'whoami',
    access: staff,
    handler: (_input, { context }) => ({
      content: [{ type: 'text', text: context.user.email }],
    }),
  });
  new McpServerTool({
    name: 'whoami',
    access: everyone,
    handler: (_input, { context }) => ({
      content: [
        {
          type: 'text',
          // @ts-expect-error Everyone is admitted, also a caller without a user.
          text: context.user.email,
        },
      ],
    }),
  });
}

export function verifyAccessIsARequiredSynchronousTypeGuard(): void {
  const isStaff = (context: RequestContext): boolean =>
    context.user !== undefined;
  const isStaffLater = async (context: RequestContext): Promise<boolean> =>
    Promise.resolve(context.user !== undefined);

  new McpServerTool({
    name: 'close_ticket',
    access: staff,
    handler: () => ({ content: [] }),
  });
  new McpServerTool(
    // @ts-expect-error A primitive says who is admitted to it.
    {
      name: 'close_ticket',
      handler: () => ({ content: [] }),
    },
  );
  new McpServerTool({
    name: 'close_ticket',
    // @ts-expect-error A plain boolean function narrows no context.
    access: isStaff,
    handler: () => ({ content: [] }),
  });
  new McpServerTool({
    name: 'close_ticket',
    // @ts-expect-error An asynchronous rule gives a promise, which would admit everyone.
    access: isStaffLater,
    handler: () => ({ content: [] }),
  });
}

export function verifyConfigFieldsAreKnown(): void {
  new McpServerTool({
    name: 'close_ticket',
    title: 'Close a ticket',
    access: staff,
    handler: () => ({ content: [] }),
  });
  new McpServerTool({
    name: 'close_ticket',
    // @ts-expect-error The field is `title`.
    titel: 'Close a ticket',
    access: staff,
    handler: () => ({ content: [] }),
  });
}

export function verifyStructuredContentFitsTheOutputSchema(): void {
  new McpServerTool({
    name: 'latest_ticket',
    access: staff,
    outputSchema: ticketId,
    handler: () => ({ structuredContent: { id: '7' } }),
  });
  new McpServerTool({
    name: 'latest_ticket',
    access: staff,
    outputSchema: ticketId,
    // @ts-expect-error The output schema says that `id` is a string.
    handler: () => ({ structuredContent: { id: 7 } }),
  });
}

export function verifySchemasAreInferredInAnyPropertyOrder(): void {
  new McpServerTool({
    handler: ({ id }) => ({ structuredContent: { id } }),
    outputSchema: ticketId,
    name: 'find_ticket',
    inputSchema: ticketId,
    access: staff,
  });
  new McpServerTool({
    // @ts-expect-error The output schema says that `id` is a string.
    handler: ({ id }) => ({ structuredContent: { id: id.length } }),
    outputSchema: ticketId,
    name: 'find_ticket',
    inputSchema: ticketId,
    access: staff,
  });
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

export function verifyNamedOutputSchemaIsPassed(): void {
  new McpServerTool<StaffContext, StaffContext, undefined, typeof ticketId>({
    handler: () => ({ structuredContent: { id: '7' } }),
    name: 'latest_ticket',
    outputSchema: ticketId,
    access: staff,
  });
  new McpServerTool<StaffContext, StaffContext, undefined, typeof ticketId>(
    // @ts-expect-error The type arguments name an output schema, and the config has none.
    {
      name: 'latest_ticket',
      access: staff,
      handler: () => ({ structuredContent: { id: '7' } }),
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

export function verifyObserveHasAClock(): void {
  new McpServerPrimitives([openingHours], {
    observe: { clock: globalThis, observers: [] },
  });
  new McpServerPrimitives([openingHours], {
    // @ts-expect-error The package has no clock of its own.
    observe: { observers: [] },
  });
}

export function verifyObserverStartIsSynchronous(): void {
  const written: string[] = [];
  const write = async (line: string): Promise<void> => {
    await Promise.resolve();
    written.push(line);
  };
  const writesAtTheEnd: McpObserver =
    ({ name }) =>
    async ({ outcome }) => {
      await write(`${name} ${outcome}`);
    };
  const writesAtTheStart = async ({ name }: McpOperation) => {
    await write(name);
    return () => undefined;
  };

  new McpServerPrimitives([openingHours], {
    observe: {
      clock: globalThis,
      observers: [
        writesAtTheEnd,
        // @ts-expect-error An asynchronous start gives a promise and no end function.
        writesAtTheStart,
      ],
    },
  });
}

export function verifyObserverDoesNotChangeTheReport(): void {
  const rewrite = (operation: McpOperation, end: McpOperationEnd) => {
    if (operation.kind !== 'resource') {
      // @ts-expect-error The other observers get the same operation.
      operation.input = undefined;
    }
    // @ts-expect-error The other observers get the same operation.
    operation.name = 'another_tool';
    // @ts-expect-error The other observers get the same operation.
    operation.kind = 'prompt';
    if (end.outcome === 'error') {
      // @ts-expect-error The other observers get the same end.
      end.error = undefined;
      // @ts-expect-error The other observers get the same end.
      end.durationMs = 1;
      // @ts-expect-error The other observers get the same end.
      end.outcome = 'error';
    } else {
      // @ts-expect-error The other observers get the same end.
      end.result = undefined;
      // @ts-expect-error The other observers get the same end.
      end.durationMs = 0;
      // @ts-expect-error The other observers get the same end.
      end.outcome = 'success';
    }
  };
  const read = (operation: McpOperation, end: McpOperationEnd) =>
    `${operation.name} ${end.durationMs}`;

  new McpServerPrimitives([openingHours], {
    observe: {
      clock: globalThis,
      observers: [
        (operation) => (end) => {
          rewrite(operation, end);
          read(operation, end);
        },
      ],
    },
  });
}
