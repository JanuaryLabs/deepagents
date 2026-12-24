import type {
  McpServer,
  ReadResourceResult,
  ServerContext,
} from '@modelcontextprotocol/server';

import type { Answer } from './mcp-answer.ts';
import type { McpHandlerExtra } from './mcp-handler-extra.ts';
import { type PrimitiveConfig, describeTo } from './mcp-primitive-config.ts';
import {
  type McpRegistration,
  McpServerPrimitive,
} from './mcp-server-primitive.ts';

/** The SDK's own resource config, without the field the class types itself. */
type SdkResourceConfig = Omit<
  Parameters<McpServer['registerResource']>[2],
  'description'
>;

type ResourceConfig<Context, Admitted extends Context> = SdkResourceConfig &
  PrimitiveConfig<Context, Admitted> & {
    uri: string;
    handler: (
      uri: URL,
      extra: McpHandlerExtra<Admitted>,
    ) => Answer<ReadResourceResult>;
  };

/** A resource with a fixed URI as a value: the SDK's registration config, an access rule and a handler. */
export class McpServerResource<
  Context,
  Admitted extends Context,
> extends McpServerPrimitive<Context> {
  override readonly kind = 'resource';
  override readonly capability = 'resources';
  override readonly name: string;
  /** The URI a client reads it at. */
  readonly uri: string;
  readonly #config: ResourceConfig<Context, Admitted>;

  constructor(config: ResourceConfig<Context, Admitted>) {
    super();
    this.name = config.name;
    this.uri = config.uri;
    this.#config = config;
  }

  override readonly admit = (context: Context): McpRegistration | undefined => {
    const { name, uri, access, description, handler, ...sdk } = this.#config;
    if (!access(context)) {
      return undefined;
    }
    const config = { ...sdk, description: describeTo(context, description) };
    return (server, wrap) => {
      const run = wrap((url: URL, mcp: ServerContext) =>
        handler(url, { context, mcp }),
      );
      server.registerResource(name, uri, config, run);
    };
  };

  override registerPlaceholder(server: McpServer): void {
    const id = crypto.randomUUID();
    server
      .registerResource(id, `urn:uuid:${id}`, {}, () => ({ contents: [] }))
      .remove();
  }
}
