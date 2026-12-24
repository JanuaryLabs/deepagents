import type { McpServerPrimitive } from './mcp-server-primitive.ts';

/** A set refused because two of its primitives of one kind have the same name. */
export class McpDuplicatePrimitiveError extends Error {
  override readonly name = 'McpDuplicatePrimitiveError';

  constructor({
    kind,
    name,
  }: Pick<McpServerPrimitive<never>, 'kind' | 'name'>) {
    super(`Two primitives of the kind ${kind} have the name ${name}`);
  }
}
