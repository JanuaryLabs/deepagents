import { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';

/** The table of admitted digests in `schema`, with the ledger of schema-drift in the same schema. */
export function declaration(schema: string): PostgresDeclaration {
  return new PostgresDeclaration(
    [
      `CREATE SCHEMA "${schema}"`,
      `CREATE TABLE "${schema}".zukhruf_admitted_messages (
  turn_id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL,
  digest TEXT NOT NULL
)`,
      `CREATE INDEX zukhruf_admitted_messages_chat
  ON "${schema}".zukhruf_admitted_messages (chat_id)`,
    ],
    {
      name: '@deepagents/experimental/admitted-messages',
      ledgerSchema: schema,
    },
  );
}
