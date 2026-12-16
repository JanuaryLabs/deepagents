import type { PostgresStoreDatabase } from '@deepagents/context';
import type { ConversationId } from '@deepagents/sessions';

/** The channel a team mailbox write notifies when it commits; its payload is the recipient's chat id (ADR 0009). */
export function teamMailChannel(schema: string): string {
  return `eve_team_mail:${schema}`;
}

/** Wakes every `wait_agent` of `recipient` when the caller's transaction commits. */
export async function notifyTeamMail(
  db: PostgresStoreDatabase,
  recipient: ConversationId,
): Promise<void> {
  await db.query(`SELECT pg_notify($1, $2)`, [
    teamMailChannel(db.schema),
    recipient.chatId,
  ]);
}
