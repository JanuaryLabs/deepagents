import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import {
  McpServer,
  SdkError,
  type ServerCapabilities,
  createMcpHandler,
} from '@modelcontextprotocol/server';
import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import {
  type McpObserver,
  type McpServerPrimitive,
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

describe('registerAll', () => {
  void it.each(['2025-11-25', '2026-07-28'], (revision) =>
    it(`lets the error of a rule through: HTTP 500 for the client and the same error for onerror, on ${revision}`, async () => {
      await using resources = new AsyncDisposableStack();
      const failure = new Error('the staff directory is down');
      const listTickets = new McpServerTool({
        name: 'list_tickets',
        access: signedIn,
        handler: () => ({ content: [] }),
      });
      const closeTicket = new McpServerTool({
        name: 'close_ticket',
        access: (context: Context): context is StaffContext => {
          if (context.staff) {
            throw failure;
          }
          return false;
        },
        handler: () => ({ content: [] }),
      });
      const primitives = new McpServerPrimitives([listTickets, closeTicket]);
      const thrown: unknown[] = [];
      const reported: Error[] = [];
      const statuses: number[] = [];
      const handler = createMcpHandler(
        () => {
          const server = new McpServer({ name: 'support', version: '1.0.0' });
          try {
            primitives.registerAll(server, {
              email: 'agent@example.test',
              staff: true,
            });
          } catch (error) {
            thrown.push(error);
            throw error;
          }
          return server;
        },
        {
          legacy: 'stateless',
          responseMode: 'json',
          onerror: (error) => {
            reported.push(error);
          },
        },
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

      await assert.rejects(
        client.connect(
          new StreamableHTTPClientTransport(
            new URL('http://support.test/mcp'),
            {
              fetch: async (input, init) => {
                const response = await handler.fetch(new Request(input, init));
                statuses.push(response.status);
                return response;
              },
            },
          ),
        ),
        { name: 'SdkHttpError', status: 500 },
      );

      assert.deepStrictEqual(statuses, [500]);
      assert.equal(thrown.length, 1);
      assert.equal(thrown[0], failure);
      assert.equal(reported.length, 1);
      assert.equal(reported[0], failure);
    }),
  );

  void it.each(
    (['tool', 'prompt', 'resource'] as const).flatMap((kind) =>
      (['rule', 'description'] as const).map((failing) => ({ kind, failing })),
    ),
    ({ kind, failing }) =>
      it(`lets the error of the ${failing} of a ${kind} through, and registers nothing`, async () => {
        await using resources = new AsyncDisposableStack();
        const failure = new Error('the staff directory is down');
        const fail = () => {
          throw failure;
        };
        const config = {
          name: 'broken',
          access: (context: Context): context is Context =>
            failing === 'rule' ? fail() : signedIn(context),
          description: () => (failing === 'description' ? fail() : 'Works.'),
        };
        const broken = {
          tool: () =>
            new McpServerTool({ ...config, handler: () => ({ content: [] }) }),
          prompt: () =>
            new McpServerPrompt({
              ...config,
              handler: () => ({ messages: [] }),
            }),
          resource: () =>
            new McpServerResource({
              ...config,
              uri: 'support://broken',
              handler: () => ({ contents: [] }),
            }),
        }[kind]();
        const listTickets = new McpServerTool({
          name: 'list_tickets',
          access: signedIn,
          handler: () => ({ content: [] }),
        });
        const primitives = new McpServerPrimitives([listTickets, broken]);
        const server = new McpServer({ name: 'support', version: '1.0.0' });
        const client = new Client({ name: 'host', version: '1.0.0' });
        resources.defer(() => client.close());
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();

        assert.throws(
          () => {
            primitives.registerAll(server, {
              email: 'agent@example.test',
              staff: true,
            });
          },
          (error) => {
            assert.equal(error, failure);
            return true;
          },
        );
        await server.connect(serverSide);
        await client.connect(clientSide);

        assert.deepStrictEqual(client.getServerCapabilities(), {});
      }),
  );

  it('runs each rule and each description function once, for the admitted and the refused, also after the client lists and calls', async () => {
    await using resources = new AsyncDisposableStack();
    const runs: string[] = [];
    const listTickets = new McpServerTool({
      name: 'list_tickets',
      access: (context: Context): context is Context => {
        runs.push('list_tickets');
        return signedIn(context);
      },
      handler: () => ({ content: [] }),
    });
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: (context: Context): context is Context => {
        runs.push('find_ticket');
        return signedIn(context);
      },
      description: ({ email }) => {
        runs.push('describe find_ticket');
        return `Find a ticket ${email} may read.`;
      },
      handler: () => ({ content: [] }),
    });
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: (context: Context): context is StaffContext => {
        runs.push('close_ticket');
        return staff(context);
      },
      description: () => {
        runs.push('describe close_ticket');
        return 'Close a ticket.';
      },
      handler: () => ({ content: [] }),
    });
    const replyToTicket = new McpServerPrompt({
      name: 'reply_to_ticket',
      access: (context: Context): context is Context => {
        runs.push('reply_to_ticket');
        return signedIn(context);
      },
      description: () => {
        runs.push('describe reply_to_ticket');
        return 'Reply to a ticket.';
      },
      handler: () => ({ messages: [] }),
    });
    const escalate = new McpServerPrompt({
      name: 'escalate',
      access: (context: Context): context is StaffContext => {
        runs.push('escalate');
        return staff(context);
      },
      description: () => {
        runs.push('describe escalate');
        return 'Escalate a ticket.';
      },
      handler: () => ({ messages: [] }),
    });
    const openingHours = new McpServerResource({
      name: 'opening_hours',
      uri: 'support://opening-hours',
      access: (context: Context): context is Context => {
        runs.push('opening_hours');
        return signedIn(context);
      },
      description: () => {
        runs.push('describe opening_hours');
        return 'When support is open.';
      },
      handler: () => ({ contents: [] }),
    });
    const onCall = new McpServerResource({
      name: 'on_call',
      uri: 'support://on-call',
      access: (context: Context): context is StaffContext => {
        runs.push('on_call');
        return staff(context);
      },
      description: () => {
        runs.push('describe on_call');
        return 'Who is on call.';
      },
      handler: () => ({ contents: [] }),
    });
    const primitives = new McpServerPrimitives([
      listTickets,
      findTicket,
      closeTicket,
      replyToTicket,
      escalate,
      openingHours,
      onCall,
    ]);
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();

    primitives.registerAll(server, {
      email: 'visitor@example.test',
      staff: false,
    });
    await server.connect(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    await client.callTool({ name: 'find_ticket' });
    const { prompts } = await client.listPrompts();
    await client.getPrompt({ name: 'reply_to_ticket' });
    const listed = await client.listResources();
    await client.readResource({ uri: 'support://opening-hours' });

    assert.equal(tools.length, 2);
    assert.equal(prompts.length, 1);
    assert.equal(listed.resources.length, 1);
    assert.deepStrictEqual(runs.toSorted(), [
      'close_ticket',
      'describe find_ticket',
      'describe opening_hours',
      'describe reply_to_ticket',
      'escalate',
      'find_ticket',
      'list_tickets',
      'on_call',
      'opening_hours',
      'reply_to_ticket',
    ]);
  });

  it('registers the primitives the set was built with, also after the array changed', async () => {
    await using resources = new AsyncDisposableStack();
    const tool = (name: string) =>
      new McpServerTool({
        name,
        access: signedIn,
        handler: () => ({ content: [] }),
      });
    const tools = [tool('find_ticket'), tool('list_tickets')];
    const primitives = new McpServerPrimitives(tools);
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();

    tools.splice(0, 1, tool('close_ticket'), tool('list_tickets'));
    primitives.registerAll(server, {
      email: 'agent@example.test',
      staff: true,
    });
    await server.connect(serverSide);
    await client.connect(clientSide);
    const listed = await client.listTools();

    assert.deepStrictEqual(
      listed.tools.map(({ name }) => name),
      ['find_ticket', 'list_tickets'],
    );
  });

  it("gives the SDK's own error on a connected server that did not declare the kind, and leaves nothing behind for a registration after the close", async () => {
    await using resources = new AsyncDisposableStack();
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: signedIn,
      handler: () => ({ content: [] }),
    });
    const primitives = new McpServerPrimitives([findTicket]);
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    const agent = { email: 'agent@example.test', staff: true };
    const connect = async () => {
      const client = new Client({ name: 'host', version: '1.0.0' });
      resources.defer(() => client.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      await client.connect(clientSide);
      return client;
    };
    await connect();

    assert.throws(
      () => {
        primitives.registerAll(server, agent);
      },
      (error) => {
        assert.ok(error instanceof SdkError);
        assert.equal(
          error.message,
          'Cannot register capabilities after connecting to transport',
        );
        return true;
      },
    );
    await server.close();
    primitives.registerAll(server, agent);
    const client = await connect();
    const { tools } = await client.listTools();

    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ['find_ticket'],
    );
  });

  it('declares the three kinds without listChanged and answers empty lists to a caller admitted to none', async () => {
    await using resources = new AsyncDisposableStack();
    const closeTicket = new McpServerTool({
      name: 'close_ticket',
      access: staff,
      handler: () => ({ content: [] }),
    });
    const escalate = new McpServerPrompt({
      name: 'escalate',
      access: staff,
      handler: () => ({ messages: [] }),
    });
    const onCall = new McpServerResource({
      name: 'on_call',
      uri: 'support://on-call',
      access: staff,
      handler: () => ({ contents: [] }),
    });
    const primitives = new McpServerPrimitives([closeTicket, escalate, onCall]);
    const connect = async (context: Context) => {
      const server = new McpServer({ name: 'support', version: '1.0.0' });
      const client = new Client({ name: 'host', version: '1.0.0' });
      resources.defer(() => client.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      primitives.registerAll(server, context);
      await server.connect(serverSide);
      await client.connect(clientSide);
      return client;
    };

    const list = async (client: Client) => {
      const { tools } = await client.listTools();
      const { prompts } = await client.listPrompts();
      const listed = await client.listResources();
      return {
        tools: tools.map(({ name }) => name),
        prompts: prompts.map(({ name }) => name),
        resources: listed.resources.map(({ name }) => name),
      };
    };

    const visitor = await connect({
      email: 'visitor@example.test',
      staff: false,
    });
    const agent = await connect({ email: 'agent@example.test', staff: true });
    const visitorSees = await list(visitor);
    const agentSees = await list(agent);

    const declared = {
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: { listChanged: false },
    };
    assert.deepStrictEqual(visitor.getServerCapabilities(), declared);
    assert.deepStrictEqual(agent.getServerCapabilities(), declared);
    assert.deepStrictEqual(visitorSees, {
      tools: [],
      prompts: [],
      resources: [],
    });
    assert.deepStrictEqual(agentSees, {
      tools: ['close_ticket'],
      prompts: ['escalate'],
      resources: ['on_call'],
    });
  });

  it('keeps a capability the host declared, and declares no kind the set does not hold', async () => {
    await using resources = new AsyncDisposableStack();
    const findTicket = new McpServerTool({
      name: 'find_ticket',
      access: signedIn,
      handler: () => ({ content: [] }),
    });
    const agent = { email: 'agent@example.test', staff: true };
    const declareOver = async (
      declaredByHost: ServerCapabilities,
      primitives: McpServerPrimitives<Context>,
    ) => {
      const server = new McpServer(
        { name: 'support', version: '1.0.0' },
        { capabilities: declaredByHost },
      );
      const client = new Client({ name: 'host', version: '1.0.0' });
      resources.defer(() => client.close());
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      primitives.registerAll(server, agent);
      await server.connect(serverSide);
      await client.connect(clientSide);
      return client.getServerCapabilities();
    };

    const kept = await declareOver(
      { tools: { listChanged: true }, logging: {} },
      new McpServerPrimitives([findTicket]),
    );
    const nothingHeld = await declareOver({}, new McpServerPrimitives([]));

    assert.deepStrictEqual(kept, { tools: { listChanged: true }, logging: {} });
    assert.deepStrictEqual(nothingHeld, {});
  });

  it("serves two sets on one server, reports each run to its own set's observers, and lets the SDK's own error through for a name or a URI the server has", async () => {
    await using resources = new AsyncDisposableStack();
    const tool = (name: string) =>
      new McpServerTool({
        name,
        access: signedIn,
        handler: () => ({ content: [{ type: 'text', text: `ran ${name}` }] }),
      });
    const prompt = (name: string) =>
      new McpServerPrompt({
        name,
        access: signedIn,
        handler: () => ({ messages: [] }),
      });
    const resource = (name: string, uri: string) =>
      new McpServerResource({
        name,
        uri,
        access: signedIn,
        handler: () => ({ contents: [] }),
      });
    const observeInto = (reports: string[]) => {
      const observer: McpObserver =
        ({ kind, name }) =>
        ({ outcome }) => {
          reports.push(`${kind} ${name} ${outcome}`);
        };
      return { observe: { clock: globalThis, observers: [observer] } };
    };
    const agent = { email: 'agent@example.test', staff: true };
    const ticketReports: string[] = [];
    const invoiceReports: string[] = [];
    const tickets = new McpServerPrimitives(
      [
        tool('find_ticket'),
        prompt('explain_ticket'),
        resource('ticket_help', 'support://tickets'),
      ],
      observeInto(ticketReports),
    );
    const invoices = new McpServerPrimitives(
      [
        tool('find_invoice'),
        prompt('explain_invoice'),
        resource('invoice_help', 'support://invoices'),
      ],
      observeInto(invoiceReports),
    );
    const server = new McpServer({ name: 'support', version: '1.0.0' });
    server.registerTool('ping', {}, () => ({
      content: [{ type: 'text', text: 'pong' }],
    }));
    const client = new Client({ name: 'host', version: '1.0.0' });
    resources.defer(() => client.close());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();

    tickets.registerAll(server, agent);
    invoices.registerAll(server, agent);
    const refuses = (
      repeated: McpServerPrimitive<Context>,
      message: string,
    ) => {
      assert.throws(
        () => {
          new McpServerPrimitives([repeated]).registerAll(server, agent);
        },
        { name: 'Error', message },
      );
    };
    refuses(tool('find_ticket'), 'Tool find_ticket is already registered');
    refuses(tool('ping'), 'Tool ping is already registered');
    refuses(
      prompt('explain_ticket'),
      'Prompt explain_ticket is already registered',
    );
    refuses(
      resource('more_help', 'support://tickets'),
      'Resource support://tickets is already registered',
    );
    await server.connect(serverSide);
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const { prompts } = await client.listPrompts();
    const listed = await client.listResources();
    const answers: unknown[] = [];
    for (const { name } of tools) {
      const { content } = await client.callTool({ name });
      answers.push(content);
    }
    for (const { name } of prompts) {
      await client.getPrompt({ name });
    }
    for (const { uri } of listed.resources) {
      await client.readResource({ uri });
    }

    assert.deepStrictEqual(
      tools.map(({ name }) => name),
      ['ping', 'find_ticket', 'find_invoice'],
    );
    assert.deepStrictEqual(
      prompts.map(({ name }) => name),
      ['explain_ticket', 'explain_invoice'],
    );
    assert.deepStrictEqual(
      listed.resources.map(({ uri }) => uri),
      ['support://tickets', 'support://invoices'],
    );
    assert.deepStrictEqual(answers, [
      [{ type: 'text', text: 'pong' }],
      [{ type: 'text', text: 'ran find_ticket' }],
      [{ type: 'text', text: 'ran find_invoice' }],
    ]);
    assert.deepStrictEqual(ticketReports, [
      'tool find_ticket success',
      'prompt explain_ticket success',
      'resource ticket_help success',
    ]);
    assert.deepStrictEqual(invoiceReports, [
      'tool find_invoice success',
      'prompt explain_invoice success',
      'resource invoice_help success',
    ]);
  });
});
