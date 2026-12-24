import type { McpServer } from '@modelcontextprotocol/server';

import { McpDuplicatePrimitiveError } from './mcp-duplicate-primitive-error.ts';
import { type Observe, observed, unobserved } from './mcp-observed-handler.ts';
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
  readonly #observe: Observe | undefined;

  constructor(
    primitives: readonly McpServerPrimitive<Context>[],
    { observe }: { observe?: Observe } = {},
  ) {
    const names = {
      tool: new Set<string>(),
      prompt: new Set<string>(),
      resource: new Set<string>(),
    };
    const resources = new Map<string, { name: string; uri: string }>();
    for (const primitive of primitives) {
      const { kind, name } = primitive;
      if (names[kind].has(name)) {
        throw new McpDuplicatePrimitiveError({ kind, name });
      }
      names[kind].add(name);
      if (primitive instanceof McpServerResource) {
        const { uri } = primitive;
        const { href } = new URL(uri);
        const first = resources.get(href);
        if (first !== undefined) {
          throw new McpDuplicatePrimitiveError({
            href,
            resources: [first, { name, uri }],
          });
        }
        resources.set(href, { name, uri });
      }
    }
    this.#primitives = [...primitives];
    this.#observe = observe;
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
    const observe = this.#observe;
    for (const { primitive, register } of admissions) {
      const { kind, name } = primitive;
      register?.(
        server,
        observe === undefined ? unobserved : observed(observe, { kind, name }),
      );
    }
  }
}
