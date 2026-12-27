import type { SqliteDatabase } from '@zukhruf/database/sqlite';
import { transaction } from '@zukhruf/sqlite-transaction';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

import type { ConversationId } from '@deepagents/sessions';

import { communicationSchema } from '../communication-schema.ts';
import { declaration } from '../ddl.sqlite.ts';
import type {
  InterAgentCommunication,
  MailboxEndTurnResult,
  MailboxEnqueueResult,
} from '../types.ts';
import {
  type MailboxDriver,
  type Signal,
  isTerminal,
} from './mailbox-driver.ts';

const itemRows = z.array(
  z.object({
    sequence: z.number(),
    communication: z
      .string()
      .transform((text): unknown => JSON.parse(text))
      .pipe(communicationSchema),
  }),
);

/**
 * The SQL of the mailbox on SQLite. No method awaits, so its SQL has run when
 * its call returns. A write is an immediate transaction, or a savepoint inside
 * the one that the host has open.
 */
export class SqliteMailboxDriver implements MailboxDriver {
  readonly #database: SqliteDatabase;
  readonly #db: DatabaseSync;

  constructor(database: SqliteDatabase) {
    this.#database = database;
    this.#db = database.connection;
  }

  provision(signal: Signal): undefined {
    this.#database.provision(declaration, { rows: 'keep', signal });
  }

  async beginTurn(recipient: ConversationId, turnId: string): Promise<void> {
    this.#write(() => {
      this.#db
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
    });
  }

  async enqueue(
    communication: InterAgentCommunication,
  ): Promise<MailboxEnqueueResult> {
    const { recipient } = communication;
    return this.#write(() => {
      const consumed =
        isTerminal(communication) &&
        this.#exists(
          `SELECT 1
             FROM zukhruf_mailbox_consumed_terminal_ids
            WHERE communication_id = ?
            LIMIT 1`,
          communication.id,
        );
      if (!consumed) {
        this.#db
          .prepare(
            `INSERT OR IGNORE INTO zukhruf_mailbox_items (
               recipient_chat_id,
               recipient_user_id,
               communication
             ) VALUES (?, ?, ?)`,
          )
          .run(
            recipient.chatId,
            recipient.userId,
            JSON.stringify(communication),
          );
      }
      return {
        recipientActive: this.#exists(
          `SELECT 1
             FROM zukhruf_mailbox_activity
            WHERE recipient_chat_id = ?
              AND recipient_user_id = ?
            LIMIT 1`,
          recipient.chatId,
          recipient.userId,
        ),
      };
    });
  }

  async endTurn(
    recipient: ConversationId,
    turnId: string,
  ): Promise<MailboxEndTurnResult> {
    return this.#write(() => {
      const { changes } = this.#db
        .prepare(
          `DELETE FROM zukhruf_mailbox_activity
            WHERE recipient_chat_id = ?
              AND recipient_user_id = ?
              AND turn_id = ?`,
        )
        .run(recipient.chatId, recipient.userId, turnId);
      return {
        hasPending: this.#hasPending(recipient),
        turnEnded: changes > 0,
      };
    });
  }

  async hasPending(recipient: ConversationId): Promise<boolean> {
    return this.#hasPending(recipient);
  }

  async hasPendingTriggerTurn(recipient: ConversationId): Promise<boolean> {
    return this.#exists(
      `SELECT 1
         FROM zukhruf_mailbox_items
        WHERE recipient_chat_id = ?
          AND recipient_user_id = ?
          AND json_extract(communication, '$.triggerTurn') = 1
        LIMIT 1`,
      recipient.chatId,
      recipient.userId,
    );
  }

  async drain(
    recipient: ConversationId,
    take: (pending: readonly InterAgentCommunication[]) => number,
  ): Promise<InterAgentCommunication[]> {
    return this.#write(() => {
      const items = itemRows.parse(
        this.#db
          .prepare(
            `SELECT sequence, communication
               FROM zukhruf_mailbox_items
              WHERE recipient_chat_id = ?
                AND recipient_user_id = ?
              ORDER BY sequence`,
          )
          .all(recipient.chatId, recipient.userId),
      );
      const taken = items.slice(
        0,
        take(items.map(({ communication }) => communication)),
      );
      const last = taken.at(-1);
      if (last === undefined) return [];
      const keepId = this.#db.prepare(
        `INSERT OR IGNORE
           INTO zukhruf_mailbox_consumed_terminal_ids (communication_id)
         VALUES (?)`,
      );
      for (const { communication } of taken) {
        if (isTerminal(communication)) keepId.run(communication.id);
      }
      this.#db
        .prepare(
          `DELETE FROM zukhruf_mailbox_items
            WHERE recipient_chat_id = ?
              AND recipient_user_id = ?
              AND sequence <= ?`,
        )
        .run(recipient.chatId, recipient.userId, last.sequence);
      return taken.map(({ communication }) => communication);
    });
  }

  async forget(recipient: ConversationId): Promise<void> {
    this.#write(() => {
      for (const table of [
        'zukhruf_mailbox_items',
        'zukhruf_mailbox_activity',
      ]) {
        this.#db
          .prepare(
            `DELETE FROM ${table}
              WHERE recipient_chat_id = ? AND recipient_user_id = ?`,
          )
          .run(recipient.chatId, recipient.userId);
      }
    });
  }

  #write<T>(work: () => T extends PromiseLike<unknown> ? never : T): T {
    return transaction(this.#db, work, { mode: 'immediate' });
  }

  #hasPending(recipient: ConversationId): boolean {
    return this.#exists(
      `SELECT 1
         FROM zukhruf_mailbox_items
        WHERE recipient_chat_id = ?
          AND recipient_user_id = ?
        LIMIT 1`,
      recipient.chatId,
      recipient.userId,
    );
  }

  #exists(sql: string, ...params: string[]): boolean {
    return this.#db.prepare(sql).get(...params) !== undefined;
  }
}
