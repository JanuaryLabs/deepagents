import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/** The marks' table in `schema`, with the ledger of schema-drift in the same schema. */
export function regenerateMarksDeclaration(
  schema = 'public',
): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".eve_regenerate_marks (
  session_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL
)`,
    ],
    { name: '@deepagents/eve/regenerate', ledgerSchema: schema },
  );
}
