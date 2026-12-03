import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/** The table of tombstones in `schema`, with the ledger of schema-drift in the same schema. */
export function declaration(schema: string): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".zukhruf_deleted_conversations (
  chat_id TEXT PRIMARY KEY,
  deleted_at BIGINT NOT NULL
)`,
    ],
    {
      name: '@deepagents/experimental/deleted-conversations',
      ledgerSchema: schema,
    },
  );
}
