import type { McpServerPrimitive } from './mcp-server-primitive.ts';
import type { McpServerResource } from './mcp-server-resource.ts';

type NamedResource = Pick<McpServerResource<never, never>, 'name' | 'uri'>;

type Duplicate =
  | Pick<McpServerPrimitive<never>, 'kind' | 'name'>
  | {
      /** The URI as the SDK compares it. */
      href: string;
      resources: readonly [NamedResource, NamedResource];
    };

/** A set refused because two of its primitives of one kind have the same name, or two of its resources the same URI. */
export class McpDuplicatePrimitiveError extends Error {
  override readonly name = 'McpDuplicatePrimitiveError';

  constructor(duplicate: Duplicate) {
    if ('href' in duplicate) {
      const [first, second] = duplicate.resources;
      super(
        `The resources ${first.name} (${first.uri}) and ${second.name} (${second.uri}) have the same URI ${duplicate.href}`,
      );
    } else {
      super(
        `Two primitives of the kind ${duplicate.kind} have the name ${duplicate.name}`,
      );
    }
  }
}
