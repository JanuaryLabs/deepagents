import type { StandardSchemaWithJSON } from '@modelcontextprotocol/server';

/** The schema of a primitive's input, or `undefined` when it takes none. */
export type Schema = StandardSchemaWithJSON | undefined;

/** What a handler gets as input: what the schema parsed, or `undefined` without one. */
export type Input<S extends Schema> = S extends StandardSchemaWithJSON
  ? StandardSchemaWithJSON.InferOutput<S>
  : undefined;
