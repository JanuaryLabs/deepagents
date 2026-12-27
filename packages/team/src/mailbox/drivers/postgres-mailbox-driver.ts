import type {
  PostgresDatabase,
  PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import {
  type PostgresParameter,
  type PostgresQueryable,
  quoteIdentifier,
} from '@zukhruf/sql/postgres';
import { z } from 'zod';

import type { ConversationId } from '@deepagents/sessions';

import { communicationSchema } from '../communication-schema.ts';
import { declaration } from '../ddl.postgres.ts';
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
    sequence: z.string(),
    communication: communicationSchema,
  }),
);

const existsRows = z.tuple([z.object({ exists: z.boolean() })]);

async function exists(
  queryable: PostgresQueryable,
  sql: string,
  params: readonly PostgresParameter[],
  signal: Signal,
): Promise<boolean> {
  return existsRows.parse(await queryable.query(sql, params, { signal }))[0]
    .exists;
}

/** The SQL of the mailbox on Postgres, on the host's database or inside one open transaction of it. */
export class PostgresMailboxDriver implements MailboxDriver {
  readonly #at: PostgresDatabase | PostgresDatabaseTransaction;
  readonly #schema: string;
  readonly #items: string;
  readonly #activity: string;
  readonly #consumedTerminalIds: string;

  constructor(
    at: PostgresDatabase | PostgresDatabaseTransaction,
    schema: string,
  ) {
    const quoted = quoteIdentifier(schema);
    this.#at = at;
    this.#schema = schema;
    this.#items = `${quoted}."zukhruf_mailbox_items"`;
    this.#activity = `${quoted}."zukhruf_mailbox_activity"`;
    this.#consumedTerminalIds = `${quoted}."zukhruf_mailbox_consumed_terminal_ids"`;
  }

  provision(signal: Signal): Promise<void> | undefined {
    // Whoever opened the transaction provisioned: a provision inside it waits
    // for a second connection of the pool.
    if (!('provision' in this.#at)) return undefined;
    return this.#at.provision(declaration(this.#schema), {
      rows: 'keep',
      signal,
    });
  }

  async beginTurn(
    recipient: ConversationId,
    turnId: string,
    signal: Signal,
  ): Promise<void> {
    await this.#forRecipient(recipient, signal, (queryable) =>
      queryable.query(
        `INSERT INTO ${this.#activity}
           (recipient_chat_id, recipient_user_id, turn_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (recipient_chat_id, recipient_user_id)
         DO UPDATE SET turn_id = EXCLUDED.turn_id`,
        [recipient.chatId, recipient.userId, turnId],
        { signal },
      ),
    );
  }

  async enqueue(
    communication: InterAgentCommunication,
    signal: Signal,
  ): Promise<MailboxEnqueueResult> {
    const { recipient } = communication;
    return this.#forRecipient(recipient, signal, async (queryable) => {
      const consumed =
        isTerminal(communication) &&
        (await exists(
          queryable,
          `SELECT EXISTS (
             SELECT 1 FROM ${this.#consumedTerminalIds}
              WHERE communication_id = $1)`,
          [communication.id],
          signal,
        ));
      if (!consumed) {
        await queryable.query(
          `INSERT INTO ${this.#items}
             (communication_id, recipient_chat_id, recipient_user_id, communication)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (communication_id) DO NOTHING`,
          [
            communication.id,
            recipient.chatId,
            recipient.userId,
            JSON.stringify(communication),
          ],
          { signal },
        );
      }
      return {
        recipientActive: await exists(
          queryable,
          `SELECT EXISTS (
             SELECT 1 FROM ${this.#activity}
              WHERE recipient_chat_id = $1 AND recipient_user_id = $2)`,
          [recipient.chatId, recipient.userId],
          signal,
        ),
      };
    });
  }

  async endTurn(
    recipient: ConversationId,
    turnId: string,
    signal: Signal,
  ): Promise<MailboxEndTurnResult> {
    return this.#forRecipient(recipient, signal, async (queryable) => {
      const ended = await queryable.query(
        `DELETE FROM ${this.#activity}
          WHERE recipient_chat_id = $1
            AND recipient_user_id = $2
            AND turn_id = $3
          RETURNING turn_id`,
        [recipient.chatId, recipient.userId, turnId],
        { signal },
      );
      return {
        hasPending: await this.#hasPending(queryable, recipient, signal),
        turnEnded: ended.length === 1,
      };
    });
  }

  async hasPending(
    recipient: ConversationId,
    signal: Signal,
  ): Promise<boolean> {
    return this.#hasPending(this.#at.queryable, recipient, signal);
  }

  async hasPendingTriggerTurn(
    recipient: ConversationId,
    signal: Signal,
  ): Promise<boolean> {
    return exists(
      this.#at.queryable,
      `SELECT EXISTS (
         SELECT 1 FROM ${this.#items}
          WHERE recipient_chat_id = $1
            AND recipient_user_id = $2
            AND communication @> '{"triggerTurn": true}')`,
      [recipient.chatId, recipient.userId],
      signal,
    );
  }

  async drain(
    recipient: ConversationId,
    take: (pending: readonly InterAgentCommunication[]) => number,
    signal: Signal,
  ): Promise<InterAgentCommunication[]> {
    return this.#forRecipient(recipient, signal, async (queryable) => {
      const items = itemRows.parse(
        await queryable.query(
          `SELECT sequence, communication
             FROM ${this.#items}
            WHERE recipient_chat_id = $1
              AND recipient_user_id = $2
            ORDER BY sequence`,
          [recipient.chatId, recipient.userId],
          { signal },
        ),
      );
      const taken = items.slice(
        0,
        take(items.map(({ communication }) => communication)),
      );
      if (taken.length === 0) return [];
      const communications = taken.map(({ communication }) => communication);
      await queryable.query(
        `INSERT INTO ${this.#consumedTerminalIds} (communication_id)
         SELECT unnest($1::text[])
         ON CONFLICT (communication_id) DO NOTHING`,
        [communications.filter(isTerminal).map(({ id }) => id)],
        { signal },
      );
      await queryable.query(
        `DELETE FROM ${this.#items}
          WHERE sequence = ANY($1::bigint[])`,
        [taken.map(({ sequence }) => sequence)],
        { signal },
      );
      return communications;
    });
  }

  async forget(recipient: ConversationId, signal: Signal): Promise<void> {
    await this.#forRecipient(recipient, signal, async (queryable) => {
      for (const table of [this.#items, this.#activity]) {
        await queryable.query(
          `DELETE FROM ${table}
            WHERE recipient_chat_id = $1 AND recipient_user_id = $2`,
          [recipient.chatId, recipient.userId],
          { signal },
        );
      }
    });
  }

  /**
   * Runs `work` while it holds the recipient's lock, so enqueue, drain and turn
   * handoff on one mailbox take turns across every worker, as SQLite's
   * immediate transactions do.
   */
  async #forRecipient<T>(
    recipient: ConversationId,
    signal: Signal,
    work: (queryable: PostgresQueryable) => Promise<T>,
  ): Promise<T> {
    return this.#at.queryable.transaction(
      async (queryable) => {
        await queryable.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
          [
            `zukhruf:mailbox:${JSON.stringify([this.#schema, recipient.chatId, recipient.userId])}`,
          ],
          { signal },
        );
        return work(queryable);
      },
      { signal },
    );
  }

  async #hasPending(
    queryable: PostgresQueryable,
    recipient: ConversationId,
    signal: Signal,
  ): Promise<boolean> {
    return exists(
      queryable,
      `SELECT EXISTS (
         SELECT 1 FROM ${this.#items}
          WHERE recipient_chat_id = $1 AND recipient_user_id = $2)`,
      [recipient.chatId, recipient.userId],
      signal,
    );
  }
}
