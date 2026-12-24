import type {
  CallToolResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
  ToolResultFor,
} from '@modelcontextprotocol/server';

import type { Answer } from './mcp-answer.ts';
import type { McpHandlerExtra } from './mcp-handler-extra.ts';
import { type PrimitiveConfig, describeTo } from './mcp-primitive-config.ts';
import type { Input, RequiredSchema, Schema } from './mcp-schema.ts';
import {
  type McpRegistration,
  McpServerPrimitive,
} from './mcp-server-primitive.ts';

/** The SDK does not export its tool config, so it comes from `registerTool`, without the fields the class types itself. */
type SdkToolConfig = Omit<
  Parameters<McpServer['registerTool']>[1],
  'description' | 'inputSchema' | 'outputSchema'
>;

type ToolConfig<
  Context,
  Admitted extends Context,
  I extends Schema,
  O extends Schema,
> = SdkToolConfig &
  PrimitiveConfig<Context, Admitted> & {
    inputSchema?: I;
    outputSchema?: O;
    handler: (
      input: Input<I>,
      extra: McpHandlerExtra<Admitted>,
    ) => Answer<ToolResultFor<O>>;
  } & RequiredSchema<'inputSchema', I> &
  RequiredSchema<'outputSchema', O>;

/**
 * Binds a handler to the request's context. The SDK gives a handler what its
 * `inputSchema` parsed and checks the result against its `outputSchema`, but
 * here both schemas are type parameters, for which its callback type stays
 * unresolved. The two signatures say that link. `handlerFor` in
 * mcp-server-prompt.ts is a copy of this one: mirror each change there, until
 * a third place needs it (backlog #10243).
 */
function handlerFor<Admitted, I extends Schema, O extends Schema>(
  handler: (
    input: Input<I>,
    extra: McpHandlerExtra<Admitted>,
  ) => Answer<ToolResultFor<O>>,
  context: Admitted,
): (input: unknown, mcp: ServerContext) => Answer<CallToolResult>;
function handlerFor(
  handler: (
    input: unknown,
    extra: McpHandlerExtra<unknown>,
  ) => Answer<CallToolResult>,
  context: unknown,
): (input: unknown, mcp: ServerContext) => Answer<CallToolResult> {
  return (input, mcp) => handler(input, { context, mcp });
}

/** A tool as a value: the SDK's registration config, an access rule and a handler. */
export class McpServerTool<
  Context,
  Admitted extends Context,
  I extends Schema = undefined,
  O extends Schema = undefined,
> extends McpServerPrimitive<Context> {
  override readonly kind = 'tool';
  override readonly capability = 'tools';
  override readonly name: string;
  readonly #config: ToolConfig<Context, Admitted, I, O>;

  constructor(config: ToolConfig<Context, Admitted, I, O>) {
    super();
    this.name = config.name;
    this.#config = config;
  }

  override readonly admit = (context: Context): McpRegistration | undefined => {
    const { name, access, description, inputSchema, handler, ...sdk } =
      this.#config;
    if (!access(context)) {
      return undefined;
    }
    const bound = handlerFor<Admitted, I, O>(handler, context);
    const config = {
      ...sdk,
      description: describeTo(context, description),
    };
    return (server, wrap) => {
      const run = wrap(bound);
      if (inputSchema === undefined) {
        server.registerTool<StandardSchemaWithJSON>(name, config, (mcp) =>
          run(undefined, mcp),
        );
      } else {
        server.registerTool<StandardSchemaWithJSON, StandardSchemaWithJSON>(
          name,
          { ...config, inputSchema },
          run,
        );
      }
    };
  };

  override registerPlaceholder(server: McpServer): void {
    server
      .registerTool(crypto.randomUUID(), {}, () => ({ content: [] }))
      .remove();
  }
}
