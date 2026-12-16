import type {
  CompactionStrategy,
  StoredHistoryMessage,
} from 'eve/experimental/compaction';
import { z } from 'zod';

import type { RegenerateMarks } from './regenerate-marks.ts';

/**
 * eve 1.16.0 anchors each person's message to its turn in `metadata`, which
 * neither `StoredHistoryMessage` nor eve's docs name (ADR 0007, G1), so it is
 * read through this check and the regenerate test pins it on every eve bump.
 */
const anchoredMessage = z.object({
  role: z.literal('user'),
  kind: z.literal('user'),
  metadata: z.object({ 'eve.turn': z.string() }),
});

/**
 * Drops the marked turn's exchange before a model call of its session;
 * otherwise runs `inner`, or eve's own compaction (`below()`) when `inner`
 * is absent. It never takes the mark: once the exchange is out of the
 * history, a retried or later call falls through.
 */
export function regenerateCompaction(
  marks: RegenerateMarks,
  inner?: CompactionStrategy,
): CompactionStrategy {
  return async (ctx, below) => {
    const superseded = await marks.superseded(ctx.session.id);
    const kept =
      superseded === undefined
        ? undefined
        : withoutExchange(ctx.history, superseded.turnId);
    if (kept !== undefined) return kept;
    return inner === undefined ? below() : inner(ctx, below);
  };
}

/**
 * The history without the turn's person messages and everything up to the
 * next person message of another turn, the re-sent one; `undefined` when the
 * turn is not in the history or nothing was sent after it.
 */
function withoutExchange(
  history: readonly StoredHistoryMessage[],
  turnId: string,
): StoredHistoryMessage[] | undefined {
  const start = history.findIndex(
    (message) => anchoredTurn(message) === turnId,
  );
  if (start === -1) return undefined;
  const end = history.findIndex((message, index) => {
    if (index <= start) return false;
    const turn = anchoredTurn(message);
    return turn !== undefined && turn !== turnId;
  });
  if (end === -1) return undefined;
  return [...history.slice(0, start), ...history.slice(end)];
}

/** The turn a person's message is anchored to; `undefined` for every other message. */
function anchoredTurn(message: StoredHistoryMessage): string | undefined {
  const anchored = anchoredMessage.safeParse(message);
  return anchored.success ? anchored.data.metadata['eve.turn'] : undefined;
}
