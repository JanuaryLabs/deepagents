import type { UIMessage } from 'ai';

/** What the channel is about to send to a session. */
export type OutgoingContent = {
  readonly kind: 'message';
  readonly message: UIMessage;
  /** The message's own digest, so a resend with other content is told apart. */
  readonly digest: string;
};

/**
 * A send the channel stored before eve gets it, so a process that dies
 * between the two leaves a row the next request sends again under its key.
 *
 * Ledger (strike 2 of "store the row, send under its id, delete it after"):
 * the source is `TurnOutbox` in packages/agent/src/storage/outboxes.ts with
 * `OutboxRelay` in packages/agent/src/storage/outbox-relay.ts. This copy holds
 * one open row per session, not a queue, and the next request that takes the
 * session's lock repeats the send, not a relay. ADR 0001 forbids importing the
 * old engine, and both engines stay, so this copy ends only by extraction at a
 * third consumer (#10643). Mirror a fix of the shared rule in both and name
 * the files of both in the commit.
 */
export interface Outgoing {
  /** eve's `idempotencyKey` for the send, and for every repeat of it. */
  readonly key: string;
  readonly content: OutgoingContent;
  /** The line after eve's tail when it was admitted: its delivery is consumed at or after it. */
  readonly from: number;
}
