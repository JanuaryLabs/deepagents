import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

/** The schema of a primitive's input, or `undefined` when it takes none. */
export type Schema = StandardSchemaWithJSON | undefined;

/** Type arguments that name a schema make its field required. A config keeps the optional field too, because the schema's type is inferred from it. */
export type RequiredSchema<
  Field extends string,
  S extends Schema,
> = undefined extends S ? unknown : Record<Field, S>;

/** What a handler gets as input: what the schema parsed, or `undefined` without one. */
export type Input<S extends Schema> = S extends StandardSchemaWithJSON
  ? StandardSchemaWithJSON.InferOutput<S>
  : undefined;
