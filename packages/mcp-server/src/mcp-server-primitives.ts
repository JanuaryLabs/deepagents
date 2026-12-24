import type { McpServer } from '@modelcontextprotocol/server';

import { McpDuplicatePrimitiveError } from './mcp-duplicate-primitive-error.ts';
import type { McpServerPrimitive } from './mcp-server-primitive.ts';
import { McpServerResource } from './mcp-server-resource.ts';

/**
 * The primitives of one server, built once at module scope.
 *
 * `Context` is marked `in` because TypeScript compares a method's parameters
 * in both directions, and the published declaration hides the type of
 * `#primitives`: without it, a host could pass a set where a set of a smaller
 * `Context` is expected.
 */
export class McpServerPrimitives<in Context> {
  readonly #primitives: readonly McpServerPrimitive<Context>[];

  constructor(primitives: readonly McpServerPrimitive<Context>[]) {
    const names = {
      tool: new Set<string>(),
      prompt: new Set<string>(),
      resource: new Set<string>(),
    };
    const uris = new Set<string>();
    for (const primitive of primitives) {
      const { kind, name } = primitive;
      if (names[kind].has(name)) {
        throw new McpDuplicatePrimitiveError({ kind, name });
      }
      names[kind].add(name);
      if (primitive instanceof McpServerResource) {
        const uri = new URL(primitive.uri).href;
        if (uris.has(uri)) {
          throw new McpDuplicatePrimitiveError({ kind: 'resource', uri });
        }
        uris.add(uri);
      }
    }
    this.#primitives = [...primitives];
  }

  /** Registers on this server what this context is admitted to. Call it before the server connects. */
  registerAll(server: McpServer, context: Context): void {
    const admissions = this.#primitives.map((primitive) => ({
      primitive,
      register: primitive.admit(context),
    }));
    const kinds = Map.groupBy(admissions, ({ primitive }) => primitive.kind);
    for (const [{ primitive }] of kinds.values()) {
      const { capability } = primitive;
      if (server.server.getCapabilities()[capability] === undefined) {
        server.server.registerCapabilities({
          [capability]: { listChanged: false },
        });
      }
    }
    for (const admissionsOfKind of kinds.values()) {
      if (admissionsOfKind.every(({ register }) => register === undefined)) {
        admissionsOfKind[0].primitive.registerPlaceholder(server);
      }
    }
    for (const { register } of admissions) {
      register?.(server);
    }
  }
}
