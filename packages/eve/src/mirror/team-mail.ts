import type { PostgresDatabaseTransaction } from '@zukhruf/database/postgres';

import type { ConversationId } from '@deepagents/sessions';

/** The channel a team mailbox write notifies when it commits; its payload is the recipient's chat id (ADR 0009). */
export function teamMailChannel(schema: string): string {
  return `eve_team_mail:${schema}`;
}

/** Wakes every `wait_agent` of `recipient` when `transaction` commits. */
export async function notifyTeamMail(
  transaction: PostgresDatabaseTransaction,
  recipient: ConversationId,
): Promise<void> {
  await transaction.queryable.query(`SELECT pg_notify($1, $2)`, [
    teamMailChannel(transaction.schema),
    recipient.chatId,
  ]);
}
