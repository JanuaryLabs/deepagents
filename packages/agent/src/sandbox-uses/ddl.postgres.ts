import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/** The table of last uses in `schema`, with the ledger of schema-drift in the same schema. */
export function declaration(schema: string): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".zukhruf_sandbox_uses (
  chat_id TEXT PRIMARY KEY,
  turn_id TEXT,
  used_at BIGINT NOT NULL
)`,
    ],
    {
      name: '@deepagents/agent/sandbox-uses',
      ledgerSchema: schema,
    },
  );
}
