import type { ServerContext } from '@modelcontextprotocol/server';

/** What every handler gets beside its input: the host's values, narrowed by the rule, and the SDK's own context. */
export type McpHandlerExtra<Admitted> = {
  context: Admitted;
  mcp: ServerContext;
};
