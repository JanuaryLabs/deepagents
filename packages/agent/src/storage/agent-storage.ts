import type {
  ContextStore,
  StreamManager,
  StreamStore,
} from '@deepagents/context';
import type {
  DeletedConversationStore,
  DeletedConversations,
} from '@deepagents/sessions';
import type { MailboxStore, TransactionalMailboxStore } from '@deepagents/team';

import type { AdmittedMessageStore } from '../admitted-messages/store.ts';
import type {
  SettleQueue,
  TransactionalSettleIntents,
} from '../queue/settle-intent.ts';
import type { TransactionalTurnQueue, TurnQueue } from '../queue/turn-queue.ts';
import type {
  TransactionalWakeScheduler,
  WakeScheduler,
} from '../queue/wake-scheduler.ts';
import type { SandboxUseStore } from '../sandbox-uses/store.ts';
import type { SandboxIdleWake } from '../sandbox/sandbox-idle-wake.ts';

/** An agent tree: the root conversation and every sub-agent under it. */
export interface AgentTree {
  userId: string;
  /** The root conversation's chat id. */
  treeId: string;
}

/**
 * The storage parts as one admission sees them: every read and write lands
 * in one unit, which commits when `work` resolves and leaves nothing when it
 * throws or its process dies.
 */
export interface AdmissionScope {
  store: ContextStore;
  streams: StreamStore;
  mailboxStore: TransactionalMailboxStore;
  queue: TransactionalTurnQueue;
  /** The settle intents of the follow-ups `settleQueue` opened. */
  settleIntents: TransactionalSettleIntents;
  /** The due stops of chats' sandboxes, on `sandboxIdleWakes`'s queue. */
  sandboxIdleWakes: TransactionalWakeScheduler<SandboxIdleWake>;
  /** The tombstones of deleted chats: a delete writes them with its rows' removal, and every admission reads them. */
  deletedConversations: DeletedConversationStore;
  /** The digests of the user messages turns were admitted for: an admission writes one with the turn's stream. */
  admittedMessages: AdmittedMessageStore;
  /** The last use of each chat's sandbox outside a turn: a plugin's borrow writes it, and a due stop reads it. */
  sandboxUses: SandboxUseStore;
}

/**
 * Where a runtime keeps its conversations, streams, turns and mail, and how
 * it admits work to an agent tree. A storage builds its parts on one
 * database, so `admit` can bind all of them to one transaction; there is no
 * way to hand it parts that live elsewhere.
 */
export abstract class AgentStorage {
  abstract readonly store: ContextStore;
  /** Stream subsystem over this storage's stream store. */
  abstract readonly streams: StreamManager;
  abstract readonly queue: TurnQueue;
  /** Durable pending inter-agent input. Distinct from the TurnQueue scheduler. */
  abstract readonly mailboxStore: MailboxStore;
  /** Due stops of idle chats' sandboxes, on their own queue beside the turn queue. */
  abstract readonly sandboxIdleWakes: WakeScheduler<SandboxIdleWake>;
  /** The tombstones of deleted chats, read before a sandbox opens outside an admission. */
  abstract readonly deletedConversations: DeletedConversations;

  /**
   * Starts the storage: its tables fit, its queues exist, and what a stopped
   * process left is on its way. The runtime calls it before anything else, so
   * a host's stack only builds the storage. A call beside a running one shares
   * it, one after a success does nothing, and one after a failure tries again.
   *
   * A host that drives a storage with no runtime need not call it: `admit`,
   * `settleQueue` and every verb of `queue` and `sandboxIdleWakes` wait for it
   * themselves, and each store makes its own tables at its first verb.
   */
  abstract initialize(): Promise<void>;

  /**
   * Opens the queue of `followUp`'s settle intents, creating it when
   * missing. An admission records intents only for a follow-up whose queue
   * is open.
   */
  abstract settleQueue(followUp: string): Promise<SettleQueue>;

  /**
   * Runs `work` while no other admission to `tree` runs, on any worker that
   * shares this storage's database, with the parts bound to one unit.
   * Resolves with what `work` returned once that unit has committed.
   */
  abstract admit<T>(
    tree: AgentTree,
    work: (scope: AdmissionScope) => Promise<T>,
  ): Promise<T>;
}
