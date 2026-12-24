import type { McpServerPrimitive } from './mcp-server-primitive.ts';

type Duplicate =
  | Pick<McpServerPrimitive<never>, 'kind' | 'name'>
  | { kind: 'resource'; uri: string };

/** A set refused because two of its primitives of one kind have the same name, or two of its resources the same URI. */
export class McpDuplicatePrimitiveError extends Error {
  override readonly name = 'McpDuplicatePrimitiveError';

  constructor(duplicate: Duplicate) {
    const shared =
      'uri' in duplicate ? `URI ${duplicate.uri}` : `name ${duplicate.name}`;
    super(`Two primitives of the kind ${duplicate.kind} have the ${shared}`);
  }
}
