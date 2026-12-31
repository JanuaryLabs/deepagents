import { Backoff, delay as clockDelay } from '@zukhruf/async';
import {
  PostgresDatabase,
  type PostgresDatabaseTransaction,
} from '@zukhruf/database/postgres';
import { LeaderSelector, type Term } from '@zukhruf/election';
import { Mutex, MutexElection } from '@zukhruf/mutex';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import type { PostgresDeclaration } from '@zukhruf/schema-drift/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import {
  type PostgresParameter,
  type PostgresQueryable,
  quoteIdentifier,
} from '@zukhruf/sql/postgres';
import { type UIMessage, isTextUIPart } from 'ai';
import type { Client, SessionStreamEvent } from 'eve/client';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { z } from 'zod';

import { type ChatInfo, ContextStore, isRecord } from '@deepagents/context';
import {
  type AgentHistoryItem,
  AgentThread,
  type ChildProgress,
  ConversationArchivedError,
  type ConversationId,
  ConversationNotArchivedError,
  ConversationNotFoundError,
  type ConversationStatus,
  type ConversationStatusChange,
  type ConversationStatusEvent,
  type ConversationStatusFacts,
  DeletedConversationStore,
  EmptySessionTitleError,
  type SessionRead,
  type SessionTurnStatus,
  TurnNotFoundError,
  childActivityMetadataSchema,
  decideConversationStatus,
  projectSession,
} from '@deepagents/sessions';
import {
  AgentThreadLimitError,
  InterAgentCommunicationTypes,
  MailboxStore,
  createInterAgentCommunication,
} from '@deepagents/team';

import { errors } from '../error-scope.ts';
import { declaration } from './declaration.ts';
import type { Outgoing, OutgoingContent } from './outgoing.ts';
import {
  LineProjection,
  agentTurnId,
  attachUploads,
  turnRequestId,
} from './projection.ts';
import { RetentionNotDefaultError } from './retention-not-default-error.ts';
import { notifyTeamMail } from './team-mail.ts';

/** How often a leader looks for newly registered sessions, and a subscriber re-reads the feed without a wake. */
const POLL_MS = 500;

/** The leader's waits between follows of one session that commit no line. */
const FOLLOW_BACKOFF = new Backoff({
  initial: POLL_MS,
  multiplier: 2,
  max: 30_000,
  jitter: { kind: 'equal' },
});

const turnStatus = {
  completed: 'completed',
  failed: 'failed',
  cancelled: 'interrupted',
} as const satisfies Record<string, SessionTurnStatus>;

const statusColumn = z.custom<ConversationStatus>().nullable();
const retentionRow = z.object({ retention: z.string().nullable() });
const openRow = z.object({ session_id: z.string(), next_line: z.number() });
const fencedRow = z.object({
  chat_id: z.string(),
  user_id: z.string(),
  tree_id: z.string(),
  parent_session_id: z.string().nullable(),
  status: statusColumn,
  superseding: z.string().nullable(),
});
const memberRow = z.object({
  session_id: z.string(),
  chat_id: z.string(),
  user_id: z.string(),
  tree_id: z.string(),
  parent_session_id: z.string().nullable(),
  status: statusColumn,
});
type MemberRow = z.infer<typeof memberRow>;
const turnStatusColumn = z.enum([
  'completed',
  'interrupted',
  'failed',
  'inProgress',
]);
const turnRow = z.object({
  agent_turn_id: z.string(),
  status: turnStatusColumn,
  error: z.string().nullable(),
});
const mirroredTurnRow = z.object({
  turn_id: z.string(),
  agent_turn_id: z.string(),
  line: z.number(),
  status: turnStatusColumn,
});
const lastTurnRow = z.object({
  session_id: z.string(),
  status: turnStatusColumn,
});
const MEMBER_COLUMNS =
  'session_id, chat_id, user_id, tree_id, parent_session_id, status';
const admittedRow = z.object({
  digest: z.string(),
  delivery_id: z.string(),
  turn_id: z.string().nullable(),
});
const uploadsRow = z.object({ uploads: z.unknown() });
const outgoingRow = z.object({
  idempotency_key: z.string(),
  content: z.custom<OutgoingContent>(isRecord),
  from_line: z.number(),
});
const consumedRow = z.object({ turn_id: z.string() });
const uiMessage = z.custom<UIMessage>();
const xminRow = z.object({ xid: z.string() });
const feedRow = z.object({
  id: z.string(),
  xid: z.string(),
  event: z.custom<ConversationStatusEvent>(),
});

export interface SessionMirrorOptions {
  /** A host pool on the world's database: the mirror's tables, the chat store each session is projected into, the sessions' tombstones, its leader lock and the runs' retention. Never ended here. */
  readonly pool: pg.Pool;
  /** Reads each session's stream, with credentials that reach every session. */
  readonly client: Client;
  /** The schema of the mirror's tables, the chat store's, the tombstones' and the leader lock's sequence. Default: `public`. */
  readonly schema?: string;
}

/** One eve turn of a mirrored session. */
export interface MirroredTurn {
  /** eve's turn id, which `cancel({ turnId })` and a regenerate mark take. */
  readonly turnId: string;
  /** Ours, `agentTurnId(conversation, sessionId, turnId)`: the id `read().turns` and the turn routes use. */
  readonly agentTurnId: string;
  /** The stream line of its `turn.started`, where a reader resumes the turn. */
  readonly line: number;
  readonly status: SessionTurnStatus;
}

/** The eve session behind a conversation; `latest` is absent before its first turn. */
export interface MirroredSession {
  readonly sessionId: string;
  /** The agent its tree's root was registered for, as eve's `describe()` names it. */
  readonly agentName: string;
  /** When its tree was archived; absent while it is not. */
  readonly archivedAt?: number;
  readonly latest?: MirroredTurn;
}

/** A person's message the channel sent to eve, by the message id the client gave it. */
export interface AdmittedMessage {
  /** The message's own digest, so a resend with other content is told apart. */
  readonly digest: string;
  /** eve's delivery of the message. */
  readonly deliveryId: string;
  /** eve's turn that took it in; absent until the channel saw it consumed. */
  readonly turnId?: string;
}

/** The session's leader lost its term: a newer one already wrote this session. */
class StaleTermError extends Error {
  override readonly name = 'StaleTermError';
  static {
    errors.brand(this, 'StaleTermError');
  }
  constructor(sessionId: string, epoch: bigint) {
    super(`The term of epoch ${epoch} no longer leads session ${sessionId}`);
  }
}

/** Following one session failed; the leader follows it again from its stored line, after a wait when it committed none. */
class MirrorFollowWarning extends Error {
  override readonly name = 'MirrorFollowWarning';
  static {
    errors.brand(this, 'MirrorFollowWarning');
  }
  readonly code = 'DEEPAGENTS_EVE_MIRROR_FOLLOW_FAILED';

  constructor(sessionId: string, failure: unknown) {
    super(
      `Following eve session ${sessionId} failed: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
  }
}

/** A session whose last follow committed no line. */
interface FollowPause {
  /** Its follows in a row that committed no line. */
  readonly follows: number;
  /** When the leader may follow it again, on `performance.now()`. */
  readonly until: number;
}

/**
 * The only writer of our copy of eve sessions: the registry, each stream
 * line keyed `(sessionId, line, index)`, and the status feed (ADR 0006).
 */
export class SessionMirror implements AsyncDisposable {
  readonly #pool: pg.Pool;
  readonly #client: Client;
  readonly #store: ContextStore<'postgres'>;
  readonly #tombstones: DeletedConversationStore<'postgres'>;
  readonly #mailbox: MailboxStore<'postgres'>;
  readonly #database: PostgresDatabase;
  readonly #mutex: Mutex;
  readonly #channel: string;
  readonly #closing = new AbortController();

  private constructor(parts: {
    readonly pool: pg.Pool;
    readonly client: Client;
    readonly store: ContextStore<'postgres'>;
    readonly tombstones: DeletedConversationStore<'postgres'>;
    readonly mailbox: MailboxStore<'postgres'>;
    readonly database: PostgresDatabase;
    readonly mutex: Mutex;
  }) {
    const { pool, client, store, tombstones, mailbox, database, mutex } = parts;
    this.#pool = pool;
    this.#client = client;
    this.#store = store;
    this.#tombstones = tombstones;
    this.#mailbox = mailbox;
    this.#database = database;
    this.#mutex = mutex;
    this.#channel = `eve_mirror_feed:${database.schema}`;
  }

  /**
   * The mirror's tables in `schema`. The host applies it with `rows: 'keep'`,
   * and calls `provision()` of a `ContextStore` and a
   * `DeletedConversationStore` on that schema, and of a `MailboxStore` when the
   * app has a team, before the mirror opens. The mirror only checks the
   * mailbox's tables, at a team child's final answer. The mailbox that the host
   * gives the team makes missing ones at its first use, or only checks them too
   * when its database has `migrate: false`: then this step alone makes them. The
   * leader lock needs no step: its store makes its sequence in the schema at
   * its first operation, so the pool's role needs `CREATE` on the schema.
   */
  static declaration(schema = 'public'): PostgresDeclaration {
    return declaration(schema);
  }

  /**
   * Opens the mirror with its chat store and tombstones on the pool and
   * schema. Throws `SchemaDriftError` when the schema does not hold the
   * mirror's tables, the chat store's or the tombstones'; runs no DDL. It does
   * not check the leader lock's sequence, which `run` makes when it first asks
   * for the lock.
   */
  static async open(options: SessionMirrorOptions): Promise<SessionMirror> {
    const { pool, client } = options;
    const schema = options.schema ?? 'public';
    const queryable = new NodePostgresQueryable(pool);
    const database = new PostgresDatabase(queryable, { schema });
    await declaration(schema).check(queryable);
    const checked = new PostgresDatabase(queryable, {
      schema,
      migrate: false,
    });
    const store = new ContextStore(checked);
    await store.provision();
    const tombstones = new DeletedConversationStore(checked);
    await tombstones.provision();
    const lock = new PostgresStore(database, {
      heartbeatInterval: 5_000,
      clock: globalThis,
    });
    return new SessionMirror({
      pool,
      client,
      store,
      tombstones,
      mailbox: new MailboxStore(checked),
      database,
      mutex: new Mutex(lock),
    });
  }

  /**
   * Throws `ConversationNotFoundError` for a deleted chat id, so the channel
   * starts no eve session that `register` would refuse.
   */
  async refuseDeleted(conversation: ConversationId): Promise<void> {
    if (await this.#tombstones.has(conversation.chatId)) {
      throw new ConversationNotFoundError(conversation.chatId);
    }
  }

  /**
   * Before the first send, or right after it when the channel's `receive`
   * starts the chat (ADR 0010): the conversation's chat gets the root's
   * `AgentThread` of `agentName`, so it can be archived and renamed at once,
   * and the session's lines are followed from line 0 into it. Idempotent: a thread already there stays.
   * Throws `ConversationNotFoundError` for a deleted chat id.
   */
  async register(root: {
    readonly sessionId: string;
    readonly conversation: ConversationId;
    /** The session's agent, as eve's `describe()` names it. */
    readonly agentName: string;
  }): Promise<void> {
    const { chatId, userId } = root.conversation;
    await this.refuseDeleted(root.conversation);
    await refuseRetention(this.#database.queryable, root.sessionId);
    await this.#database.transaction(async (tx) => {
      const store = this.#store.bind(tx);
      await store.upsertChat({ id: chatId, userId });
      await store.updateChat(chatId, (chat) =>
        AgentThread.fromMetadata(root.conversation, chat.metadata) === undefined
          ? {
              metadata: AgentThread.root(
                root.conversation,
                root.agentName,
              ).toMetadata(chat.metadata),
            }
          : undefined,
      );
      await tx.queryable.query(
        `INSERT INTO ${this.#table('sessions')}
           (session_id, chat_id, user_id, tree_id, parent_session_id, next_line, status, ended, epoch)
         VALUES ($1, $2, $3, $2, NULL, 0, NULL, false, 0)
         ON CONFLICT (session_id) DO NOTHING`,
        [root.sessionId, chatId, userId],
      );
    });
  }

  /**
   * Before a team child's first send: the child session joins its parent's
   * tree as `parentPath.resolve(taskName)`, with retention `"default"`
   * enforced, and its lines are followed from line 0 into its chat (chat id
   * = session id). Each of its settled turns then puts a `FINAL_ANSWER` in
   * the parent's mailbox, in the line's transaction (ADR 0009). Spawns of one
   * tree take turns on its root's registry row, so at most `residentLimit`
   * team children are resident at once. Idempotent: a registered child
   * resolves with its thread again. Throws `AgentThreadLimitError` when the
   * tree is full, and an error naming the path when another child holds it.
   */
  async registerChild(child: {
    readonly sessionId: string;
    readonly parentSessionId: string;
    /** One path segment under the parent. */
    readonly taskName: string;
    /** The declared subagent the child runs as. */
    readonly declarationName: string;
    /** Codex `max_concurrent_threads_per_session` less the root. */
    readonly residentLimit: number;
  }): Promise<AgentThread> {
    await refuseRetention(this.#database.queryable, child.sessionId);
    return this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      const store = this.#store.bind(tx);
      const parent = (
        await queryRows(
          db,
          memberRow,
          `SELECT ${MEMBER_COLUMNS} FROM ${this.#table('sessions')} WHERE session_id = $1`,
          [child.parentSessionId],
        )
      ).at(0);
      if (parent === undefined) {
        throw new Error(
          `eve session ${child.parentSessionId} is not registered in the mirror`,
        );
      }
      const root = await this.#locked(
        { chatId: parent.tree_id, userId: parent.user_id },
        tx,
      );
      const conversation = { chatId: child.sessionId, userId: root.user_id };
      const registered = (
        await queryRows(
          db,
          memberRow,
          `SELECT ${MEMBER_COLUMNS} FROM ${this.#table('sessions')} WHERE session_id = $1`,
          [child.sessionId],
        )
      ).at(0);
      if (registered !== undefined) {
        return agentThread(
          conversation,
          (await store.getChat(child.sessionId))?.metadata,
        );
      }
      const parentConversation = {
        chatId: parent.chat_id,
        userId: parent.user_id,
      };
      const parentThread = agentThread(
        parentConversation,
        (await store.getChat(parent.chat_id))?.metadata,
      );
      const path = parentThread.path.resolve(child.taskName);
      const occupied = (
        await queryRows(
          db,
          z.object({ session_id: z.string() }),
          `SELECT session_id FROM ${this.#table('team_children')}
          WHERE tree_id = $1 AND path = $2`,
          [root.tree_id, path.toString()],
        )
      ).at(0);
      if (occupied !== undefined) {
        throw new Error(`agent path "${path.toString()}" already exists`);
      }
      const [{ resident }] = await queryRows(
        db,
        z.object({ resident: z.number() }),
        `SELECT count(*)::int AS resident
           FROM ${this.#table('team_children')} child
           JOIN ${this.#table('sessions')} session USING (session_id)
          WHERE child.tree_id = $1
            AND (session.status IS NULL OR session.status->>'type' = 'active')`,
        [root.tree_id],
      );
      if (resident >= child.residentLimit) throw new AgentThreadLimitError();
      const thread = new AgentThread({
        conversation,
        treeId: root.tree_id,
        path,
        parentChatId: parent.chat_id,
        declarationName: child.declarationName,
      });
      await store.upsertChat({
        id: conversation.chatId,
        userId: conversation.userId,
        metadata: thread.toMetadata(undefined),
      });
      await db.query(
        `INSERT INTO ${this.#table('sessions')}
           (session_id, chat_id, user_id, tree_id, parent_session_id, next_line, status, ended, epoch)
         VALUES ($1, $1, $2, $3, $4, 0, NULL, false, 0)`,
        [child.sessionId, conversation.userId, root.tree_id, parent.session_id],
      );
      await db.query(
        `INSERT INTO ${this.#table('team_children')} (session_id, tree_id, path)
         VALUES ($1, $2, $3)`,
        [child.sessionId, root.tree_id, path.toString()],
      );
      return thread;
    });
  }

  /**
   * The `AgentThread` of a registered eve session, root or child, as a team
   * tool's actor needs it. Throws `ConversationNotFoundError`, naming the
   * session id, for a session the mirror does not hold or a deleted tree.
   */
  async thread(sessionId: string): Promise<AgentThread> {
    const member = (
      await queryRows(
        this.#database.queryable,
        memberRow,
        `SELECT ${MEMBER_COLUMNS} FROM ${this.#table('sessions')} WHERE session_id = $1`,
        [sessionId],
      )
    ).at(0);
    if (member === undefined || (await this.#tombstones.has(member.tree_id))) {
      throw new ConversationNotFoundError(sessionId);
    }
    const conversation = { chatId: member.chat_id, userId: member.user_id };
    return agentThread(
      conversation,
      (await this.#store.getChat(member.chat_id))?.metadata,
    );
  }

  /** Every member of the tree `thread` belongs to, root first, then the subagents in a stable order. */
  async members(thread: AgentThread): Promise<AgentThread[]> {
    const root = await this.#member({
      chatId: thread.treeId,
      userId: thread.conversation.userId,
    });
    const members = [
      root,
      ...(await this.#children(this.#database.queryable, root.tree_id)),
    ];
    const threads: AgentThread[] = [];
    for (const member of members) {
      const conversation = { chatId: member.chat_id, userId: member.user_id };
      threads.push(
        agentThread(
          conversation,
          (await this.#store.getChat(member.chat_id))?.metadata,
        ),
      );
    }
    return threads;
  }

  /**
   * The session read of a registered conversation, as sessions'
   * `projectSession` makes it from the mirrored chat, of one snapshot: a
   * line that commits while it reads shows in none of it. Throws
   * `ConversationNotFoundError` when the caller does not own it or it was
   * deleted.
   */
  async read(conversation: ConversationId): Promise<SessionRead> {
    return this.#snapshot(async (tx) => {
      const store = this.#store.bind(tx);
      const session = await this.#member(conversation, tx);
      const chat = await store.getChat(conversation.chatId);
      const chain = (await store.getMessages(conversation.chatId)).map(
        (message) => uiMessage.parse(message.data),
      );
      const turns = await queryRows(
        tx.queryable,
        turnRow,
        `SELECT agent_turn_id, status, error FROM ${this.#table('turns')}
          WHERE session_id = $1`,
        [session.session_id],
      );
      const archivedAt = AgentThread.fromMetadata(
        conversation,
        chat?.metadata,
      )?.archivedAt;
      return {
        ...projectSession(conversation, {
          chain,
          streams: new Map(
            turns.map((turn) => [
              turn.agent_turn_id,
              {
                status: turn.status,
                ...(turn.error === null ? {} : { error: turn.error }),
              },
            ]),
          ),
        }),
        status: session.status ?? { type: 'idle' },
        ...(archivedAt === undefined ? {} : { archivedAt }),
      };
    });
  }

  /**
   * The eve session behind a conversation and its latest turn, so the
   * channel reaches the session and resumes the turn's stream from its line,
   * of one snapshot as `read` is. Throws `ConversationNotFoundError` as
   * `read` does.
   */
  async session(conversation: ConversationId): Promise<MirroredSession> {
    return this.#snapshot(async (tx) => {
      const session = await this.#member(conversation, tx);
      const latest = (
        await queryRows(
          tx.queryable,
          mirroredTurnRow,
          `SELECT turn_id, agent_turn_id, line, status FROM ${this.#table('turns')}
          WHERE session_id = $1 ORDER BY line DESC LIMIT 1`,
          [session.session_id],
        )
      ).at(0);
      const root = { chatId: session.tree_id, userId: session.user_id };
      const thread = agentThread(
        root,
        (await this.#store.bind(tx).getChat(root.chatId))?.metadata,
      );
      return {
        sessionId: session.session_id,
        agentName: thread.declarationName,
        ...(thread.archivedAt === undefined
          ? {}
          : { archivedAt: thread.archivedAt }),
        ...(latest === undefined ? {} : { latest: mirroredTurn(latest) }),
      };
    });
  }

  /**
   * The message a conversation's caller sent with `messageId`, as `sent`
   * recorded it; `undefined` for an id never sent. Throws
   * `ConversationNotFoundError` as `read` does.
   */
  async message(
    conversation: ConversationId,
    messageId: string,
  ): Promise<AdmittedMessage | undefined> {
    const session = await this.#member(conversation);
    const row = (
      await queryRows(
        this.#database.queryable,
        admittedRow,
        `SELECT digest, delivery_id, turn_id FROM ${this.#table('messages')}
        WHERE session_id = $1 AND message_id = $2`,
        [session.session_id, messageId],
      )
    ).at(0);
    if (row === undefined) return undefined;
    return {
      digest: row.digest,
      deliveryId: row.delivery_id,
      ...(row.turn_id === null ? {} : { turnId: row.turn_id }),
    };
  }

  /**
   * Stores what the channel is about to send, before the send, so a process
   * that dies on the way leaves it to the next request (`outgoing`). Throws
   * `ConversationNotFoundError` as `read` does, and a unique violation while
   * the conversation has an open row: one message at a time is on its way.
   */
  async admit(conversation: ConversationId, outgoing: Outgoing): Promise<void> {
    const session = await this.#member(conversation);
    await this.#database.queryable.query(
      `INSERT INTO ${this.#table('outbox')} (session_id, idempotency_key, content, from_line)
       VALUES ($1, $2, $3, $4)`,
      [
        session.session_id,
        outgoing.key,
        JSON.stringify(outgoing.content),
        outgoing.from,
      ],
    );
  }

  /**
   * What was admitted and never acknowledged with `sent`: eve may have it or
   * not, so the caller sends it again under its key. Throws
   * `ConversationNotFoundError` as `read` does.
   */
  async outgoing(conversation: ConversationId): Promise<Outgoing | undefined> {
    const session = await this.#member(conversation);
    const row = (
      await queryRows(
        this.#database.queryable,
        outgoingRow,
        `SELECT idempotency_key, content, from_line FROM ${this.#table('outbox')}
          WHERE session_id = $1`,
        [session.session_id],
      )
    ).at(0);
    if (row === undefined) return undefined;
    return {
      key: row.idempotency_key,
      content: row.content,
      from: row.from_line,
    };
  }

  /**
   * Acknowledges that eve has the admitted send `key` as `deliveryId`, in one
   * transaction: its outbox row goes, and its message id is kept, so a resend
   * of the id answers with its turn (`consumed`) and a resend with other
   * content is told apart by its digest. Its `metadata.uploads` go on the user
   * message the session's chat projects for `deliveryId`, also when the leader
   * projected it first. Repeating it changes nothing, and an id already
   * recorded keeps its first record. Throws `ConversationNotFoundError` as
   * `read` does.
   */
  async sent(
    conversation: ConversationId,
    key: string,
    deliveryId: string,
  ): Promise<void> {
    await this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      // The registry row's lock takes turns with the leader's commit of this
      // session: either that commit finds the uploads, or this one finds its line.
      const { session_id: sessionId } = await this.#locked(conversation, tx);
      const open = (
        await queryRows(
          db,
          outgoingRow,
          `DELETE FROM ${this.#table('outbox')}
            WHERE session_id = $1 AND idempotency_key = $2
            RETURNING idempotency_key, content, from_line`,
          [sessionId, key],
        )
      ).at(0);
      if (open === undefined) return;
      const { message, digest } = open.content;
      const uploads =
        (isRecord(message.metadata) ? message.metadata.uploads : null) ?? null;
      await db.query(
        `INSERT INTO ${this.#table('messages')} (session_id, message_id, digest, delivery_id, turn_id, uploads)
         VALUES ($1, $2, $3, $4, NULL, $5)
         ON CONFLICT (session_id, message_id) DO NOTHING`,
        [
          sessionId,
          message.id,
          digest,
          deliveryId,
          uploads === null ? null : JSON.stringify(uploads),
        ],
      );
      if (uploads === null) return;
      const consumed = (
        await queryRows(
          db,
          consumedRow,
          `SELECT event->'data'->>'turnId' AS turn_id FROM ${this.#table('lines')}
            WHERE session_id = $1 AND line >= $2
              AND event->>'type' = 'delivery.consumed'
              AND event->'data'->>'deliveryId' = $3`,
          [sessionId, open.from_line, deliveryId],
        )
      ).at(0);
      if (consumed === undefined) return;
      await attachUploads(
        this.#store.bind(tx),
        sessionId,
        { turnId: consumed.turn_id, deliveryId },
        uploads,
      );
    });
  }

  /** Records eve's turn that took in the admitted message `messageId`; repeating it changes nothing. */
  async consumed(
    conversation: ConversationId,
    messageId: string,
    turnId: string,
  ): Promise<void> {
    const session = await this.#member(conversation);
    await this.#database.queryable.query(
      `UPDATE ${this.#table('messages')} SET turn_id = $3
        WHERE session_id = $1 AND message_id = $2`,
      [session.session_id, messageId, turnId],
    );
  }

  /**
   * The eve turn behind one of ours (`agentTurnId`), so the channel cancels
   * it. Throws `ConversationNotFoundError` as `read` does, and
   * `TurnNotFoundError` for an id the conversation never issued.
   */
  async turn(
    conversation: ConversationId,
    agentTurnId: string,
  ): Promise<MirroredTurn> {
    const session = await this.#member(conversation);
    const turn = (
      await queryRows(
        this.#database.queryable,
        mirroredTurnRow,
        `SELECT turn_id, agent_turn_id, line, status FROM ${this.#table('turns')}
        WHERE session_id = $1 AND agent_turn_id = $2`,
        [session.session_id, agentTurnId],
      )
    ).at(0);
    if (turn === undefined) throw new TurnNotFoundError(agentTurnId);
    return mirroredTurn(turn);
  }

  /**
   * The user's root sessions, newest activity first: by default the ones not
   * archived, and with `archived: true` only the archived ones, as the old
   * engine's `listHistory` and Codex's thread/list give them, of the root
   * agent `agentName` only, since agents can share one mirror schema, of
   * one snapshot as `read` is. A deleted session is gone, since its delete
   * removed its chat.
   */
  async history(
    userId: string,
    options: { readonly archived: boolean; readonly agentName: string },
  ): Promise<AgentHistoryItem[]> {
    return this.#snapshot(async (tx) => {
      const roots = await queryRows(
        tx.queryable,
        memberRow,
        `SELECT ${MEMBER_COLUMNS} FROM ${this.#table('sessions')}
          WHERE user_id = $1 AND parent_session_id IS NULL`,
        [userId],
      );
      const byChat = new Map(roots.map((root) => [root.chat_id, root]));
      const items: AgentHistoryItem[] = [];
      for (const chat of await this.#store.bind(tx).listChats({ userId })) {
        const root = byChat.get(chat.id);
        if (
          root === undefined ||
          AgentThread.fromMetadata({ chatId: chat.id, userId }, chat.metadata)
            ?.declarationName !== options.agentName
        ) {
          continue;
        }
        const item = await this.#historyItem(tx, chat, root);
        if ((item.archivedAt !== undefined) === options.archived) {
          items.push(item);
        }
      }
      return items;
    });
  }

  /**
   * Archives a root session and every subagent session of its tree, as the
   * old engine's `archiveSession` marks them: each member's `AgentThread`
   * gets `archivedAt`, and each gets an `archived` feed row, in one
   * transaction. Stopping the tree's running turns is the caller's (eve's
   * `cancel`). Throws `ConversationArchivedError` for an archived root and
   * `ConversationNotFoundError` as `read` does, for a subagent's chat too.
   */
  async archive(conversation: ConversationId): Promise<void> {
    const archivedAt = Date.now();
    await this.#markTree(conversation, 'archived', (thread) => {
      if (thread.path.isRoot && thread.archivedAt !== undefined) {
        throw new ConversationArchivedError(conversation.chatId);
      }
      return thread.archivedAt === undefined
        ? thread.archived(archivedAt)
        : undefined;
    });
  }

  /**
   * Unarchives a root session and every subagent session of its tree, with
   * an `unarchived` feed row for each, in one transaction, and resolves with
   * its history item, read of one snapshot after that commit. Throws `ConversationNotArchivedError` for a root that
   * is not archived and `ConversationNotFoundError` as `archive` does.
   */
  async unarchive(conversation: ConversationId): Promise<AgentHistoryItem> {
    await this.#markTree(conversation, 'unarchived', (thread) => {
      if (thread.path.isRoot && thread.archivedAt === undefined) {
        throw new ConversationNotArchivedError(conversation.chatId);
      }
      return thread.archivedAt === undefined ? undefined : thread.unarchived();
    });
    return this.#snapshot(async (tx) => {
      const root = await this.#member(conversation, tx);
      const chat = (
        await this.#store.bind(tx).listChats({ userId: conversation.userId })
      ).find(({ id }) => id === conversation.chatId);
      if (chat === undefined) {
        throw new ConversationNotFoundError(conversation.chatId);
      }
      return this.#historyItem(tx, chat, root);
    });
  }

  /**
   * Renames a root session, as the old engine's `setSessionTitle` does: the
   * title is trimmed, and the chat's title, the thread's `titledAt` and a
   * `titled` feed row are written in one transaction, one for every rename,
   * one to the same title included. Throws `EmptySessionTitleError` for an
   * empty title and `ConversationNotFoundError` as `archive` does.
   */
  async rename(conversation: ConversationId, title: string): Promise<void> {
    const trimmed = title.trim();
    if (trimmed === '') throw new EmptySessionTitleError(conversation.chatId);
    await this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      await this.#root(conversation, tx);
      await this.#store.bind(tx).updateChat(conversation.chatId, (chat) => {
        const thread = agentThread(conversation, chat.metadata);
        // Strictly later than the last rename, so two renames to the same
        // title within one millisecond still read as two.
        const titledAt = Math.max(Date.now(), (thread.titledAt ?? 0) + 1);
        return {
          title: trimmed,
          metadata: thread.titled(titledAt).toMetadata(chat.metadata),
        };
      });
      await this.#feed(db, [{ type: 'titled', conversation, title: trimmed }]);
    });
  }

  /**
   * Deletes a root session and every subagent session of its tree from our
   * copy, in one transaction: each member's chat, lines, turns and messages,
   * the unacknowledged one too, go, its tombstone is added, so its chat id is
   * refused from then on, and it gets a `deleted` feed row, subagents first
   * and the root last. The registry rows stay, ended, so a line the leader
   * commits meanwhile finds the tombstone and only ends its follow. Ending
   * the eve session is the caller's (`end()`): eve keeps its run data. Throws
   * `ConversationNotFoundError` as `archive` does, for a deleted root too.
   *
   * Ledger (#8799, strike 2 of the delete saga): the source is
   * `AgentRuntime.deleteSession` in packages/agent/src/runtime/agent-runtime.ts.
   * This copy drops the deleting mark, the turn stop, the sandboxes, mail,
   * streams and plugin cleanup, which eve and the channel own, and runs in
   * one transaction, since only the mirror writes our copy. ADR 0001 forbids
   * importing the old engine, and both engines stay, so this copy ends only by
   * extraction at a third consumer (#8856). Mirror every fix in both copies
   * and name both files in the commit.
   */
  async delete(conversation: ConversationId): Promise<void> {
    await this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      const store = this.#store.bind(tx);
      const tombstones = this.#tombstones.bind(tx);
      const root = await this.#root(conversation, tx);
      const members = await queryRows(
        db,
        memberRow,
        `UPDATE ${this.#table('sessions')} SET ended = true
          WHERE tree_id = $1
          RETURNING ${MEMBER_COLUMNS}`,
        [root.tree_id],
      );
      const deletedAt = Date.now();
      const order = [
        ...members.filter((member) => member.parent_session_id !== null),
        root,
      ];
      for (const member of order) {
        for (const table of ['lines', 'turns', 'messages', 'outbox'] as const) {
          await db.query(
            `DELETE FROM ${this.#table(table)} WHERE session_id = $1`,
            [member.session_id],
          );
        }
        await store.deleteChat(member.chat_id, { userId: member.user_id });
        await tombstones.add(member.chat_id, deletedAt);
      }
      await this.#feed(
        db,
        order.map((member) => ({
          type: 'deleted',
          conversation: { chatId: member.chat_id, userId: member.user_id },
        })),
      );
    });
  }

  /**
   * Marks a regenerated turn to be hidden from the read once eve drops its
   * exchange: when the mirror commits the session's next completed
   * compaction (ADR 0007), the next person's message after the turn is
   * re-parented onto the turn's user message's parent, so the re-sent message
   * and its answer replace the exchange. Until then, and after a compaction
   * that fails, the read shows both. `turnId` is eve's, the turn the
   * regenerate mark names; a later mark replaces it. Throws
   * `TurnNotFoundError` for a turn the session never ran and
   * `ConversationNotFoundError` as `archive` does.
   */
  async supersede(conversation: ConversationId, turnId: string): Promise<void> {
    await this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      // The registry row's lock holds off the leader's commit of this
      // session, which reads the mark.
      const root = await this.#root(conversation, tx);
      const turn = (
        await queryRows(
          db,
          mirroredTurnRow,
          `SELECT turn_id, agent_turn_id, line, status FROM ${this.#table('turns')}
          WHERE session_id = $1 AND turn_id = $2`,
          [root.session_id, turnId],
        )
      ).at(0);
      if (turn === undefined) throw new TurnNotFoundError(turnId);
      if (
        (await this.#store
          .bind(tx)
          .getMessage(turnRequestId(root.session_id, turnId))) === undefined
      ) {
        throw new Error(
          `turn ${turnId} of eve session ${root.session_id} holds no user message`,
        );
      }
      await db.query(
        `UPDATE ${this.#table('sessions')} SET superseding = $2 WHERE session_id = $1`,
        [root.session_id, turnId],
      );
    });
  }

  /**
   * Campaigns for the mirror's leadership and, while it leads, follows every
   * open session. Resolves when `signal` aborts or the mirror is disposed;
   * rejects with `RetentionNotDefaultError` when a child's retention is not
   * `"default"`.
   */
  async run(signal: AbortSignal): Promise<void> {
    const stop = AbortSignal.any([signal, this.#closing.signal]);
    const refused = Promise.withResolvers<never>();
    await using selector = LeaderSelector.start(
      new MutexElection({
        key: this.#mutex.key(`eve-mirror:${this.#database.schema}`),
        clock: globalThis,
      }),
      {
        takeLeadership: async (term, leading) => {
          try {
            await this.#lead(term, leading);
          } catch (error) {
            if (!(error instanceof RetentionNotDefaultError)) throw error;
            // The term ends cleanly, so the selector's disposal does not
            // throw the refusal a second time; `run` rejects with it.
            refused.reject(error);
          }
        },
      },
      {
        autoRequeue: {
          backoff: new Backoff({
            initial: POLL_MS,
            multiplier: 2,
            max: 10_000,
            jitter: { kind: 'full' },
          }),
          clock: globalThis,
        },
      },
    );
    await Promise.race([
      stop.aborted ? undefined : once(stop, 'abort'),
      selector.ended,
      refused.promise,
    ]);
  }

  /**
   * The status feed, from the shared feed table, on any process, until
   * `signal` aborts. It resolves once it listens and has taken its snapshot,
   * so every row committed after it resolves is fed.
   */
  async subscribe(
    signal: AbortSignal,
  ): Promise<AsyncIterable<ConversationStatusEvent>> {
    const stop = AbortSignal.any([signal, this.#closing.signal]);
    const listener = await this.#pool.connect();
    const listening = new DisposableStack();
    // Destroyed, not returned: a pooled connection must not keep listening.
    listening.defer(() => listener.release(true));
    try {
      await listener.query(`LISTEN ${quoteIdentifier(this.#channel)}`);
      // Every transaction below the snapshot's xmin has ended, and every
      // later one gets a higher id: reading (xid, id) in order, only below
      // xmin, never skips a row that commits late.
      const [start] = await queryRows(
        this.#database.queryable,
        xminRow,
        `SELECT pg_snapshot_xmin(pg_current_snapshot())::text AS xid`,
      );
      stop.throwIfAborted();
      const moved = listening.move();
      // A feed that is never read never runs its `finally`, so the abort releases the listener too.
      const release = () => moved.dispose();
      stop.addEventListener('abort', release, { once: true });
      return this.#fed(listener, start.xid, stop, () => {
        stop.removeEventListener('abort', release);
        release();
      });
    } finally {
      listening.dispose();
    }
  }

  async *#fed(
    listener: pg.PoolClient,
    startXid: string,
    stop: AbortSignal,
    release: () => void,
  ): AsyncGenerator<ConversationStatusEvent> {
    let wake: PromiseWithResolvers<void> = Promise.withResolvers();
    const onNotification = () => wake.resolve();
    listener.on('notification', onNotification);
    try {
      let cursor = { xid: startXid, id: '0' };
      while (!stop.aborted) {
        wake = Promise.withResolvers();
        const rows = await queryRows(
          this.#database.queryable,
          feedRow,
          `SELECT id::text AS id, xid::text AS xid, event
             FROM ${this.#table('feed')}
            WHERE (xid, id) > ($1::xid8, $2::bigint)
              AND xid < pg_snapshot_xmin(pg_current_snapshot())
            ORDER BY xid, id`,
          [cursor.xid, cursor.id],
        );
        for (const row of rows) {
          cursor = { xid: row.xid, id: row.id };
          yield row.event;
        }
        if (rows.length === 0) {
          await Promise.race([
            wake.promise,
            delay(POLL_MS, undefined, { signal: stop }),
          ]);
        }
      }
      stop.throwIfAborted();
    } finally {
      listener.off('notification', onNotification);
      release();
    }
  }

  /** Stops `run` and every subscription. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.#closing.abort();
  }

  async #lead(term: Term, signal: AbortSignal): Promise<void> {
    const following = new Map<string, Promise<void>>();
    // Of this term only: a new leader follows each session at once and pauses it itself.
    const pauses = new Map<string, FollowPause>();
    let refusal: RetentionNotDefaultError | undefined;
    while (!signal.aborted && refusal === undefined) {
      const open = await queryRows(
        this.#database.queryable,
        openRow,
        `SELECT session_id, next_line FROM ${this.#table('sessions')} WHERE NOT ended`,
      );
      const listed = new Set(open.map((session) => session.session_id));
      for (const sessionId of pauses.keys()) {
        if (!listed.has(sessionId)) pauses.delete(sessionId);
      }
      for (const { session_id: sessionId, next_line: from } of open) {
        if (following.has(sessionId)) continue;
        const pause = pauses.get(sessionId);
        if (pause !== undefined && performance.now() < pause.until) continue;
        let committed = false;
        const followed = this.#follow(
          sessionId,
          from,
          term.epoch,
          signal,
          () => {
            committed = true;
          },
        )
          .catch((error: unknown) => {
            if (error instanceof RetentionNotDefaultError) refusal = error;
            else if (!signal.aborted) {
              process.emitWarning(new MirrorFollowWarning(sessionId, error));
            }
          })
          .finally(() => {
            following.delete(sessionId);
            if (committed) {
              pauses.delete(sessionId);
              return;
            }
            const follows = pause?.follows ?? 0;
            pauses.set(sessionId, {
              follows: follows + 1,
              until: performance.now() + FOLLOW_BACKOFF.duration(follows),
            });
          });
        following.set(sessionId, followed);
      }
      await Promise.race([
        clockDelay(POLL_MS, { clock: globalThis, signal }).catch(
          (error: unknown) => {
            if (!signal.aborted) throw error;
          },
        ),
        ...following.values(),
      ]);
    }
    await Promise.all(following.values());
    if (refusal !== undefined) throw refusal;
  }

  async #follow(
    sessionId: string,
    from: number,
    epoch: bigint,
    signal: AbortSignal,
    onCommitted: () => void,
  ): Promise<void> {
    const session = this.#client.sessions.attach(sessionId, {
      streamIndex: from,
    });
    let line: SessionStreamEvent[] = [];
    for await (const event of session.stream({ startIndex: from, signal })) {
      line.push(event);
      if (event.meta.endOfLine === false) continue;
      await this.#commit(sessionId, line, epoch);
      onCommitted();
      line = [];
    }
  }

  /**
   * One whole line, in one transaction under the term's epoch: its rows, its
   * chat projection, the status feed row it decides and the cursor. A line of
   * a deleted tree only ends the session.
   */
  async #commit(
    sessionId: string,
    line: readonly SessionStreamEvent[],
    epoch: bigint,
  ): Promise<void> {
    const last = line.at(-1);
    if (last === undefined) return;
    await this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      const store = this.#store.bind(tx);
      const session = (
        await queryRows(
          db,
          fencedRow,
          `UPDATE ${this.#table('sessions')} SET epoch = $2::numeric
          WHERE session_id = $1 AND epoch <= $2::numeric
          RETURNING chat_id, user_id, tree_id, parent_session_id, status, superseding`,
          [sessionId, epoch.toString()],
        )
      ).at(0);
      if (session === undefined) throw new StaleTermError(sessionId, epoch);
      if (await this.#tombstones.bind(tx).has(session.tree_id)) {
        await db.query(
          `UPDATE ${this.#table('sessions')} SET ended = true WHERE session_id = $1`,
          [sessionId],
        );
        return;
      }
      const conversation = { chatId: session.chat_id, userId: session.user_id };
      const projection = new LineProjection(
        store,
        conversation,
        sessionId,
        async (deliveryId) => {
          const row = (
            await queryRows(
              db,
              uploadsRow,
              `SELECT uploads FROM ${this.#table('messages')}
              WHERE session_id = $1 AND delivery_id = $2`,
              [sessionId, deliveryId],
            )
          ).at(0);
          return row?.uploads ?? undefined;
        },
      );
      let facts: TurnActivity | undefined;
      let settled: SettledTurn | undefined;
      let ended = false;
      let compacted = false;
      for (const event of line) {
        const { line: at, index } = event.meta.position;
        const inserted = await db.query(
          `INSERT INTO ${this.#table('lines')} (session_id, line, idx, event)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (session_id, line, idx) DO NOTHING
           RETURNING line`,
          [sessionId, at, index, JSON.stringify(event)],
        );
        if (inserted.length === 0) continue;
        await projection.apply(event);
        if (event.type === 'child.opened') {
          await this.#open(db, store, conversation, session.tree_id, {
            sessionId,
            child: event.data.sessionId,
            name: event.data.name,
          });
        }
        if (event.type === 'turn.started') {
          await db.query(
            `INSERT INTO ${this.#table('turns')} (session_id, turn_id, agent_turn_id, line, status, error)
             VALUES ($1, $2, $3, $4, 'inProgress', NULL)
             ON CONFLICT (session_id, turn_id) DO NOTHING`,
            [
              sessionId,
              event.data.turnId,
              agentTurnId(conversation, sessionId, event.data.turnId),
              at,
            ],
          );
        }
        if (event.type === 'turn.settled') {
          settled = {
            id: `${sessionId}:${at}:${index}`,
            outcome: event.data.outcome,
            error: event.data.error?.message,
          };
          await db.query(
            `UPDATE ${this.#table('turns')} SET status = $3, error = $4
              WHERE session_id = $1 AND turn_id = $2`,
            [
              sessionId,
              event.data.turnId,
              turnStatus[event.data.outcome],
              event.data.error?.message ?? null,
            ],
          );
        }
        if (event.type === 'session.ended') ended = true;
        if (
          event.type === 'context.settled' &&
          event.data.kind === 'compaction' &&
          event.data.outcome === 'completed'
        ) {
          compacted = true;
        }
        facts = turnActivity(event) ?? facts;
      }
      const head = await projection.flush();
      const superseding =
        compacted &&
        session.superseding !== null &&
        (await dropExchange(
          store,
          conversation,
          sessionId,
          session.superseding,
        ))
          ? null
          : session.superseding;
      if (settled !== undefined && session.parent_session_id !== null) {
        await this.#deliverFinalAnswer(tx, sessionId, settled, head);
      }
      let status = session.status;
      let fed = false;
      if (facts !== undefined) {
        const next = decideConversationStatus(statusFacts(facts, head));
        if (!isDeepStrictEqual(next, status)) {
          status = next;
          const change: ConversationStatusChange = {
            type: 'change',
            conversation,
            status: next,
          };
          const child =
            session.parent_session_id === null
              ? undefined
              : await childProgress(
                  store,
                  conversation,
                  next,
                  facts.kind === 'settled'
                    ? turnStatus[facts.outcome]
                    : 'inProgress',
                );
          await db.query(
            `INSERT INTO ${this.#table('feed')} (event) VALUES ($1)`,
            [
              JSON.stringify(
                child === undefined ? change : { ...change, child },
              ),
            ],
          );
          fed = true;
        }
      }
      await db.query(
        `UPDATE ${this.#table('sessions')}
            SET next_line = GREATEST(next_line, $2), status = $3, ended = ended OR $4,
                superseding = $5
          WHERE session_id = $1`,
        [
          sessionId,
          last.meta.next ?? last.meta.position.line + 1,
          JSON.stringify(status),
          ended,
          superseding,
        ],
      );
      if (fed) await db.query(`SELECT pg_notify($1, '')`, [this.#channel]);
    });
  }

  /**
   * Puts a team child's settled turn in its parent's mailbox, in the line's
   * transaction, under the line's position key, so a line committed twice
   * delivers once. Codex forwards no interrupted child; a child of eve's own
   * (`child.opened`) is not the team's and gets nothing.
   *
   * Ledger (#8799, strike 2 of the terminal mail): the source is
   * `AgentStatusProjector.projectTerminal` in
   * packages/agent/src/control-plane/agent-status-projector.ts. This copy
   * keys the mail by the line's position instead of the stream id and reads
   * the reply from the line's projected head. ADR 0001 forbids importing the
   * old engine, and both engines stay, so this copy ends only by extraction at
   * a third consumer (#8856). Mirror every fix in both copies and name both
   * files in the commit.
   */
  async #deliverFinalAnswer(
    tx: PostgresDatabaseTransaction,
    sessionId: string,
    settled: SettledTurn,
    head: UIMessage | undefined,
  ): Promise<void> {
    if (settled.outcome === 'cancelled') return;
    const db = tx.queryable;
    const child = (
      await queryRows(
        db,
        z.object({
          path: z.string(),
          chat_id: z.string(),
          user_id: z.string(),
        }),
        `SELECT child.path, parent.chat_id, parent.user_id
         FROM ${this.#table('team_children')} child
         JOIN ${this.#table('sessions')} member USING (session_id)
         JOIN ${this.#table('sessions')} parent
           ON parent.session_id = member.parent_session_id
        WHERE child.session_id = $1`,
        [sessionId],
      )
    ).at(0);
    if (child === undefined) return;
    const recipient = { chatId: child.chat_id, userId: child.user_id };
    const text =
      head?.role === 'assistant'
        ? head.parts
            .filter(isTextUIPart)
            .map((part) => part.text)
            .join('\n')
            .trim()
        : '';
    let content: string;
    if (settled.outcome === 'failed') {
      const error =
        settled.error === undefined || settled.error === ''
          ? 'unknown error'
          : settled.error;
      content = `Agent failed: ${error}`;
    } else {
      content = text || 'Agent completed without a text response.';
    }
    // Checked here, not with the mirror, so a host without a team needs no
    // mailbox tables.
    await this.#mailbox.provision();
    const authorPath = child.path;
    await this.#mailbox.bind(tx).enqueue(
      createInterAgentCommunication({
        id: settled.id,
        type: InterAgentCommunicationTypes.FinalAnswer,
        author: { chatId: sessionId, userId: child.user_id },
        recipient,
        content,
        metadata: {
          authorPath,
          recipientPath: authorPath.slice(0, authorPath.lastIndexOf('/')),
          status: turnStatus[settled.outcome],
        },
      }),
    );
    await notifyTeamMail(tx, recipient);
  }

  /** Registers a child under its parent, with the same retention check, and opens its chat as a member of the parent's tree. */
  async #open(
    db: PostgresQueryable,
    store: ContextStore<'postgres'>,
    parent: ConversationId,
    treeId: string,
    opened: {
      readonly sessionId: string;
      readonly child: string;
      readonly name: string;
    },
  ): Promise<void> {
    await refuseRetention(db, opened.child);
    const parentThread = AgentThread.fromMetadata(
      parent,
      (await store.getChat(parent.chatId))?.metadata,
    );
    if (parentThread === undefined) {
      throw new Error(`chat ${parent.chatId} holds no agent thread`);
    }
    const conversation = { chatId: opened.child, userId: parent.userId };
    await store.upsertChat({
      id: conversation.chatId,
      userId: conversation.userId,
      metadata: new AgentThread({
        conversation,
        treeId,
        path: parentThread.path.resolve(opened.child),
        parentChatId: parent.chatId,
        declarationName: opened.name,
      }).toMetadata(undefined),
    });
    await db.query(
      `INSERT INTO ${this.#table('sessions')}
         (session_id, chat_id, user_id, tree_id, parent_session_id, next_line, status, ended, epoch)
       VALUES ($1, $1, $2, $3, $4, 0, NULL, false, 0)
       ON CONFLICT (session_id) DO NOTHING`,
      [opened.child, conversation.userId, treeId, opened.sessionId],
    );
  }

  /**
   * The registry row of a conversation its caller owns, in a tree not
   * deleted, read in `tx` when given. Throws `ConversationNotFoundError`
   * otherwise, so another owner's chat reads as absent.
   */
  async #member(
    conversation: ConversationId,
    tx?: PostgresDatabaseTransaction,
  ): Promise<MemberRow> {
    const db = tx?.queryable ?? this.#database.queryable;
    const tombstones =
      tx === undefined ? this.#tombstones : this.#tombstones.bind(tx);
    const member = (
      await queryRows(
        db,
        memberRow,
        `SELECT ${MEMBER_COLUMNS} FROM ${this.#table('sessions')}
        WHERE chat_id = $1`,
        [conversation.chatId],
      )
    ).at(0);
    if (
      member?.user_id !== conversation.userId ||
      (await tombstones.has(member.tree_id))
    ) {
      throw new ConversationNotFoundError(conversation.chatId);
    }
    return member;
  }

  /** Runs `read` in one read-only transaction whose every statement sees the snapshot of its first. */
  #snapshot<T>(
    read: (tx: PostgresDatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.#database.transaction(async (tx) => {
      await tx.queryable.query(
        'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY',
        [],
      );
      return read(tx);
    });
  }

  /** As `#member`, with the registry row locked until `tx` ends. */
  async #locked(
    conversation: ConversationId,
    tx: PostgresDatabaseTransaction,
  ): Promise<MemberRow> {
    await tx.queryable.query(
      `SELECT 1 FROM ${this.#table('sessions')} WHERE chat_id = $1 FOR UPDATE`,
      [conversation.chatId],
    );
    return this.#member(conversation, tx);
  }

  /** As `#locked`, for a root: a subagent's chat reads as absent, as the old engine's session operations read it. */
  async #root(
    conversation: ConversationId,
    tx: PostgresDatabaseTransaction,
  ): Promise<MemberRow> {
    const member = await this.#locked(conversation, tx);
    if (member.parent_session_id !== null) {
      throw new ConversationNotFoundError(conversation.chatId);
    }
    return member;
  }

  /** The tree's subagent sessions, in a stable order. */
  #children(db: PostgresQueryable, treeId: string): Promise<MemberRow[]> {
    return queryRows(
      db,
      memberRow,
      `SELECT ${MEMBER_COLUMNS} FROM ${this.#table('sessions')}
        WHERE tree_id = $1 AND parent_session_id IS NOT NULL
        ORDER BY session_id`,
      [treeId],
    );
  }

  /**
   * In one transaction, applies `mark` to the `AgentThread` of a root and of
   * every subagent of its tree, and writes a `type` feed row for each, the
   * root first.
   */
  async #markTree(
    conversation: ConversationId,
    type: 'archived' | 'unarchived',
    mark: (thread: AgentThread) => AgentThread | undefined,
  ): Promise<void> {
    await this.#database.transaction(async (tx) => {
      const db = tx.queryable;
      const store = this.#store.bind(tx);
      const root = await this.#root(conversation, tx);
      const members = [root, ...(await this.#children(db, root.tree_id))];
      for (const member of members) {
        const id = { chatId: member.chat_id, userId: member.user_id };
        await store.updateChat(member.chat_id, (chat) => {
          const next = mark(agentThread(id, chat.metadata));
          return next === undefined
            ? undefined
            : { metadata: next.toMetadata(chat.metadata) };
        });
      }
      await this.#feed(
        db,
        members.map((member) => ({
          type,
          conversation: { chatId: member.chat_id, userId: member.user_id },
        })),
      );
    });
  }

  /** Writes `events` to the feed in the caller's transaction, and wakes every subscriber when it commits. */
  async #feed(
    db: PostgresQueryable,
    events: readonly ConversationStatusEvent[],
  ): Promise<void> {
    for (const event of events) {
      await db.query(`INSERT INTO ${this.#table('feed')} (event) VALUES ($1)`, [
        JSON.stringify(event),
      ]);
    }
    await db.query(`SELECT pg_notify($1, '')`, [this.#channel]);
  }

  /** A root's history item, with each subagent's progress, as the old engine's `#historyItem` makes it. */
  async #historyItem(
    tx: PostgresDatabaseTransaction,
    chat: ChatInfo,
    root: MemberRow,
  ): Promise<AgentHistoryItem> {
    const db = tx.queryable;
    const thread = AgentThread.fromMetadata(
      { chatId: chat.id, userId: chat.userId },
      chat.metadata,
    );
    const members = await this.#children(db, root.tree_id);
    const lastTurns = await queryRows(
      db,
      lastTurnRow,
      `SELECT DISTINCT ON (session_id) session_id, status FROM ${this.#table('turns')}
        WHERE session_id = ANY($1::text[])
        ORDER BY session_id, line DESC`,
      [members.map((member) => member.session_id)],
    );
    const lastTurn = new Map(
      lastTurns.map((turn) => [turn.session_id, turn.status]),
    );
    const children: ChildProgress[] = [];
    for (const member of members) {
      children.push(
        await childProgress(
          this.#store.bind(tx),
          { chatId: member.chat_id, userId: member.user_id },
          member.status ?? { type: 'idle' },
          lastTurn.get(member.session_id),
        ),
      );
    }
    return {
      chatId: chat.id,
      userId: chat.userId,
      ...(chat.title === undefined ? {} : { title: chat.title }),
      ...(thread?.preview === undefined ? {} : { preview: thread.preview }),
      ...(thread?.archivedAt === undefined
        ? {}
        : { archivedAt: thread.archivedAt }),
      createdAt: chat.createdAt,
      updatedAt: chat.updatedAt,
      messageCount: chat.messageCount,
      status: root.status ?? { type: 'idle' },
      children,
    };
  }

  #table(
    name:
      | 'sessions'
      | 'lines'
      | 'turns'
      | 'team_children'
      | 'messages'
      | 'outbox'
      | 'feed',
  ): string {
    return `${quoteIdentifier(this.#database.schema)}."eve_mirror_${name}"`;
  }
}

function mirroredTurn(row: z.infer<typeof mirroredTurnRow>): MirroredTurn {
  return {
    turnId: row.turn_id,
    agentTurnId: row.agent_turn_id,
    line: row.line,
    status: row.status,
  };
}

/** The chat's `AgentThread`, which `register` writes for a root and `#open` for a subagent. */
function agentThread(
  conversation: ConversationId,
  metadata: Record<string, unknown> | undefined,
): AgentThread {
  const thread = AgentThread.fromMetadata(conversation, metadata);
  if (thread === undefined) {
    throw new Error(`chat ${conversation.chatId} holds no agent thread`);
  }
  return thread;
}

/**
 * Re-parents the first person's message after `turnId`'s exchange on the
 * active branch onto the parent of the turn's own user message, as
 * `regenerateCompaction` drops the exchange from eve's history. `true` once
 * the exchange is off the branch; `false` while no later message of another
 * turn is there to keep, so the mark waits for one.
 */
async function dropExchange(
  store: ContextStore<'postgres'>,
  conversation: ConversationId,
  sessionId: string,
  turnId: string,
): Promise<boolean> {
  const questionId = turnRequestId(sessionId, turnId);
  const chain = await store.getMessages(conversation.chatId);
  const start = chain.findIndex((message) => message.id === questionId);
  if (start === -1) return true;
  const kept = chain.find(
    (message, index) =>
      index > start &&
      message.name === 'user' &&
      message.id !== questionId &&
      !message.id.startsWith(`${questionId}:`),
  );
  if (kept === undefined) return false;
  await store.setMessageParent(kept.id, chain[start]?.parentId ?? null);
  return true;
}

/** A line's `turn.settled`, keyed by its position. */
interface SettledTurn {
  readonly id: string;
  readonly outcome: keyof typeof turnStatus;
  readonly error: string | undefined;
}

/** What an event says of its session's activity: a turn runs, waits paused, or has settled. */
export type TurnActivity =
  | { readonly kind: 'running' }
  | { readonly kind: 'paused' }
  | { readonly kind: 'settled'; readonly outcome: keyof typeof turnStatus };

/**
 * What an event says of the session's activity, or `undefined` when it says
 * nothing. eve announces no resume after a pause: the delivery it consumes,
 * the call it starts or the model run it requests next shows it.
 */
export function turnActivity(
  event: SessionStreamEvent,
): TurnActivity | undefined {
  switch (event.type) {
    case 'turn.started':
    case 'delivery.consumed':
    case 'call.started':
    case 'model.requested':
      return { kind: 'running' };
    case 'turn.paused':
      return { kind: 'paused' };
    case 'turn.settled':
      return { kind: 'settled', outcome: event.data.outcome };
    default:
      return undefined;
  }
}

/** A paused turn has not ended: the head's open calls decide. */
function statusFacts(
  facts: TurnActivity,
  head: UIMessage | undefined,
): ConversationStatusFacts {
  if (facts.kind === 'running') return { activity: 'running' };
  return {
    activity: 'idle',
    head,
    lastTurn: facts.kind === 'settled' ? turnStatus[facts.outcome] : undefined,
  };
}

/** A subagent's progress, as the old engine's projector reports a child's; `lastTurn` is absent before its first turn. */
async function childProgress(
  store: ContextStore<'postgres'>,
  conversation: ConversationId,
  status: ConversationStatus,
  lastTurn: SessionTurnStatus | undefined,
): Promise<ChildProgress> {
  const chat = await store.getChat(conversation.chatId);
  const thread = AgentThread.fromMetadata(conversation, chat?.metadata);
  if (thread === undefined || thread.parentChatId === null) {
    throw new Error(`chat ${conversation.chatId} holds no child thread`);
  }
  const state: ChildProgress['state'] =
    status.type === 'active' && status.activeFlags.length > 0
      ? status.activeFlags[0]
      : lastTurn === undefined
        ? 'pending'
        : lastTurn === 'inProgress'
          ? 'running'
          : lastTurn;
  return {
    chatId: conversation.chatId,
    treeId: thread.treeId,
    path: thread.path.toString(),
    parentChatId: thread.parentChatId,
    declarationName: thread.declarationName,
    state,
    activities: childActivityMetadataSchema.parse(chat?.metadata?.zukhruf)
      .childActivities,
  };
}

async function queryRows<Row extends z.ZodType>(
  db: PostgresQueryable,
  row: Row,
  text: string,
  values: readonly PostgresParameter[] = [],
): Promise<z.output<Row>[]> {
  return z.array(row).parse(await db.query(text, values));
}

/** Reads the run's `$retention` from the world's runs table (Open R8): absent or `"default"` keeps its data. */
async function refuseRetention(
  db: PostgresQueryable,
  sessionId: string,
): Promise<void> {
  const run = (
    await queryRows(
      db,
      retentionRow,
      `SELECT attributes->>'$retention' AS retention
       FROM workflow.workflow_runs WHERE id = $1`,
      [sessionId],
    )
  ).at(0);
  if (run === undefined) throw new Error(`eve has no run ${sessionId}`);
  if (run.retention !== null && run.retention !== 'default') {
    throw new RetentionNotDefaultError(sessionId, run.retention);
  }
}
