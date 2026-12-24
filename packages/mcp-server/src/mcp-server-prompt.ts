import type {
  GetPromptResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';

import type { Answer } from './mcp-answer.ts';
import type { McpHandlerExtra } from './mcp-handler-extra.ts';
import { type PrimitiveConfig, describeTo } from './mcp-primitive-config.ts';
import type { Input, Schema } from './mcp-schema.ts';
import {
  type McpRegistration,
  McpServerPrimitive,
} from './mcp-server-primitive.ts';

/** Type arguments that name a schema make `argsSchema` required. `PromptConfig` keeps its optional field too, because `A` is inferred from it. */
type RequiredArgsSchema<A extends Schema> = undefined extends A
  ? unknown
  : { argsSchema: A };

/** The SDK does not export its prompt config, so it comes from `registerPrompt`, without the fields the class types itself. */
type SdkPromptConfig = Omit<
  Parameters<McpServer['registerPrompt']>[1],
  'description' | 'argsSchema'
>;

type PromptConfig<
  Context,
  Admitted extends Context,
  A extends Schema,
> = SdkPromptConfig &
  PrimitiveConfig<Context, Admitted> & {
    argsSchema?: A;
    handler: (
      args: Input<A>,
      extra: McpHandlerExtra<Admitted>,
    ) => Answer<GetPromptResult>;
  } & RequiredArgsSchema<A>;

/**
 * Binds a handler to the request's context. The SDK gives a handler what its
 * `argsSchema` parsed, but here the schema is a type parameter, for which its
 * callback type stays unresolved. The two signatures say that link, as
 * `handlerFor` in mcp-server-tool.ts does for a tool.
 */
function handlerFor<Admitted, A extends Schema>(
  handler: (
    args: Input<A>,
    extra: McpHandlerExtra<Admitted>,
  ) => Answer<GetPromptResult>,
  context: Admitted,
): (args: unknown, mcp: ServerContext) => Answer<GetPromptResult>;
function handlerFor(
  handler: (
    args: unknown,
    extra: McpHandlerExtra<unknown>,
  ) => Answer<GetPromptResult>,
  context: unknown,
): (args: unknown, mcp: ServerContext) => Answer<GetPromptResult> {
  return (args, mcp) => handler(args, { context, mcp });
}

/** A prompt as a value: the SDK's registration config, an access rule and a handler. */
export class McpServerPrompt<
  Context,
  Admitted extends Context,
  A extends Schema = undefined,
> extends McpServerPrimitive<Context> {
  override readonly kind = 'prompt';
  override readonly capability = 'prompts';
  override readonly name: string;
  readonly #config: PromptConfig<Context, Admitted, A>;

  constructor(config: PromptConfig<Context, Admitted, A>) {
    super();
    this.name = config.name;
    this.#config = config;
  }

  override readonly admit = (context: Context): McpRegistration | undefined => {
    const { name, access, description, argsSchema, handler, ...sdk } =
      this.#config;
    if (!access(context)) {
      return undefined;
    }
    const run = handlerFor<Admitted, A>(handler, context);
    const config = { ...sdk, description: describeTo(context, description) };
    return (server) => {
      if (argsSchema === undefined) {
        server.registerPrompt(name, config, (mcp) => run(undefined, mcp));
      } else {
        server.registerPrompt<StandardSchemaWithJSON>(
          name,
          { ...config, argsSchema },
          run,
        );
      }
    };
  };

  override registerPlaceholder(server: McpServer): void {
    server
      .registerPrompt(crypto.randomUUID(), {}, () => ({ messages: [] }))
      .remove();
  }
}
