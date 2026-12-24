import type { McpAccess } from './mcp-access.ts';

/** What the three kinds add to the SDK's registration config beside their input and handler. */
export type PrimitiveConfig<Context, Admitted extends Context> = {
  name: string;
  access: McpAccess<Context, Admitted>;
  description?: string | ((context: Admitted) => string);
};

/** The description this caller sees. */
export function describeTo<Admitted>(
  context: Admitted,
  description: string | ((context: Admitted) => string) | undefined,
): string | undefined {
  return typeof description === 'function' ? description(context) : description;
}
