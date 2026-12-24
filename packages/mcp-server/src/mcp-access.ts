/**
 * The access rule: a type guard over the host's request context.
 *
 * The rule is synchronous. A handler behind it gets the narrowed context.
 */
export type McpAccess<Context, Admitted extends Context> = (
  context: Context,
) => context is Admitted;
