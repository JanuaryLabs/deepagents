import type { McpServer } from '@modelcontextprotocol/server';

import type { HandlerWrap } from './mcp-observed-handler.ts';

/** Puts one admitted primitive on the server of one request, with its handler in the wrap. */
export type McpRegistration = (server: McpServer, wrap: HandlerWrap) => void;

/** A tool, a prompt or a resource as a value, before any server exists. */
export abstract class McpServerPrimitive<Context> {
  /** Which of the three MCP primitives this is. */
  abstract readonly kind: 'tool' | 'prompt' | 'resource';
  /** The name it is registered under. */
  abstract readonly name: string;
  /**
   * Internal: the set calls it. Runs the rule, and gives the registration
   * only when the rule admits the context.
   *
   * It is a property because TypeScript compares a method's parameters in both
   * directions: as a method, a set with too small a `Context` would compile.
   */
  abstract readonly admit: (context: Context) => McpRegistration | undefined;

  /** Internal: the server capability that offers this kind. */
  abstract readonly capability: 'tools' | 'prompts' | 'resources';
  /**
   * Internal: registers a primitive of this kind and removes it at once. The
   * SDK answers a kind's list only after a first registration, so a kind with
   * nobody admitted needs this to answer an empty list.
   */
  abstract registerPlaceholder(server: McpServer): void;
}
