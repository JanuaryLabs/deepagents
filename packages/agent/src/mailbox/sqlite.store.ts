import { transaction } from '@zukhruf/sqlite-transaction';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import { type ConversationId } from '../sessions/conversation-id.ts';
import { communicationSchema } from './communication-schema.ts';
import { declaration } from './ddl.sqlite.ts';
import {
  type MailboxEndTurnResult,
  type MailboxEnqueueResult,
  MailboxStore,
} from './store.ts';
import {
  type InterAgentCommunication,
  InterAgentCommunicationTypes,
} from './types.ts';

const mailboxItemRowsSchema = z.array(
  z.object({
    sequence: z.number(),
    communication: z
      .string()
      .transform((text): unknown => JSON.parse(text))
      .pipe(communicationSchema),
  }),
);

/**
 * SQLite-backed mailbox for durable cross-process delivery, on the connection
 * it is given; the caller owns and closes the connection.
 */
export class SqliteMailboxStore extends MailboxStore {
  /** The mailbox tables; the host applies them with `rows: 'keep'` before the store opens. */
  static readonly declaration = declaration;

  readonly #database: DatabaseSync;

  /** Throws `SchemaDriftError` when the database does not store the declaration; runs no DDL. */
  constructor(database: DatabaseSync) {
    super();
    declaration.check(database);
    this.#database = database;
  }

  override async beginTurn(
    recipient: ConversationId,
    turnId: string,
  ): Promise<void> {
    transaction(
      this.#database,
      () => {
        this.#database
          .prepare(
            `INSERT INTO zukhruf_mailbox_activity (
             recipient_chat_id,
             recipient_user_id,
             turn_id
           ) VALUES (?, ?, ?)
           ON CONFLICT (recipient_chat_id, recipient_user_id)
           DO UPDATE SET turn_id = excluded.turn_id`,
          )
          .run(recipient.chatId, recipient.userId, turnId);
      },
      { mode: 'immediate' },
    );
  }

  override async enqueue(
    communication: InterAgentCommunication,
  ): Promise<MailboxEnqueueResult> {
    return transaction(
      this.#database,
      () => {
        const consumedTerminal =
          communication.type === InterAgentCommunicationTypes.FinalAnswer &&
          this.#hasConsumedTerminal(communication.id);
        if (!consumedTerminal) {
          this.#database
            .prepare(
              `INSERT OR IGNORE INTO zukhruf_mailbox_items (
               recipient_chat_id,
               recipient_user_id,
               communication
             ) VALUES (?, ?, ?)`,
            )
            .run(
              communication.recipient.chatId,
              communication.recipient.userId,
              JSON.stringify(communication),
            );
        }
        return {
          recipientActive: this.#isTurnActive(communication.recipient),
        };
      },
      { mode: 'immediate' },
    );
  }

  override async endTurn(
    recipient: ConversationId,
    turnId: string,
  ): Promise<MailboxEndTurnResult> {
    return transaction(
      this.#database,
      () => {
        const result = this.#database
          .prepare(
            `DELETE FROM zukhruf_mailbox_activity
            WHERE recipient_chat_id = ?
              AND recipient_user_id = ?
              AND turn_id = ?`,
          )
          .run(recipient.chatId, recipient.userId, turnId);
        return {
          hasPending: this.#hasPending(recipient),
          turnEnded: result.changes > 0,
        };
      },
      { mode: 'immediate' },
    );
  }

  override async forget(recipient: ConversationId): Promise<void> {
    transaction(
      this.#database,
      () => {
        for (const table of [
          'zukhruf_mailbox_items',
          'zukhruf_mailbox_activity',
        ]) {
          this.#database
            .prepare(
              `DELETE FROM ${table}
              WHERE recipient_chat_id = ? AND recipient_user_id = ?`,
            )
            .run(recipient.chatId, recipient.userId);
        }
      },
      { mode: 'immediate' },
    );
  }

  override async hasPending(recipient: ConversationId): Promise<boolean> {
    return this.#hasPending(recipient);
  }

  override async hasPendingTriggerTurn(
    recipient: ConversationId,
  ): Promise<boolean> {
    const row = this.#database
      .prepare(
        `SELECT 1
           FROM zukhruf_mailbox_items
          WHERE recipient_chat_id = ?
            AND recipient_user_id = ?
            AND json_extract(communication, '$.triggerTurn') = 1
          LIMIT 1`,
      )
      .get(recipient.chatId, recipient.userId);
    return row !== undefined;
  }

  #hasPending(recipient: ConversationId): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1
           FROM zukhruf_mailbox_items
          WHERE recipient_chat_id = ?
            AND recipient_user_id = ?
          LIMIT 1`,
      )
      .get(recipient.chatId, recipient.userId);
    return row !== undefined;
  }

  #isTurnActive(recipient: ConversationId): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1
           FROM zukhruf_mailbox_activity
          WHERE recipient_chat_id = ?
            AND recipient_user_id = ?
          LIMIT 1`,
      )
      .get(recipient.chatId, recipient.userId);
    return row !== undefined;
  }

  #hasConsumedTerminal(communicationId: string): boolean {
    const row = this.#database
      .prepare(
        `SELECT 1
           FROM zukhruf_mailbox_consumed_terminal_ids
          WHERE communication_id = ?
          LIMIT 1`,
      )
      .get(communicationId);
    return row !== undefined;
  }

  override async drain(
    recipient: ConversationId,
  ): Promise<InterAgentCommunication[]> {
    return this.#drain(recipient, false);
  }

  override async drainLeadingQueueOnly(
    recipient: ConversationId,
  ): Promise<InterAgentCommunication[]> {
    return this.#drain(recipient, true);
  }

  #drain(
    recipient: ConversationId,
    leadingQueueOnly: boolean,
  ): InterAgentCommunication[] {
    return transaction(
      this.#database,
      () => {
        const items = mailboxItemRowsSchema.parse(
          this.#database
            .prepare(
              `SELECT sequence, communication
               FROM zukhruf_mailbox_items
              WHERE recipient_chat_id = ?
                AND recipient_user_id = ?
              ORDER BY sequence`,
            )
            .all(recipient.chatId, recipient.userId),
        );
        const firstTrigger = leadingQueueOnly
          ? items.findIndex(({ communication }) => communication.triggerTurn)
          : -1;
        const consumed =
          firstTrigger === -1 ? items : items.slice(0, firstTrigger);
        const lastConsumed = consumed.at(-1);
        if (lastConsumed) {
          // Only terminal IDs get durable tombstones. Ordinary random-ID mail
          // does not need permanent dedup state after FIFO consumption.
          const tombstone = this.#database.prepare(
            `INSERT OR IGNORE
             INTO zukhruf_mailbox_consumed_terminal_ids (communication_id)
           VALUES (?)`,
          );
          for (const { communication } of consumed) {
            if (
              communication.type === InterAgentCommunicationTypes.FinalAnswer
            ) {
              tombstone.run(communication.id);
            }
          }
          this.#database
            .prepare(
              `DELETE FROM zukhruf_mailbox_items
            WHERE recipient_chat_id = ?
              AND recipient_user_id = ?
              AND sequence <= ?`,
            )
            .run(recipient.chatId, recipient.userId, lastConsumed.sequence);
        }
        return consumed.map(({ communication }) => communication);
      },
      { mode: 'immediate' },
    );
  }
}
