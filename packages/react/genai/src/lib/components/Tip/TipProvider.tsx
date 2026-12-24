import type React from 'react';
import {
  type PropsWithChildren,
  createContext,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from 'react';
import { z } from 'zod';

import { useAgent, useAgentStatus } from '../../chat/agent-context.tsx';

export interface Tip<C = unknown> {
  id: string;
  content: (context: C) => Promise<string>;
  cooldownSessions: number;
  isRelevant: (context: C) => Promise<boolean>;
}

export const TipValueContext = createContext<string>('');

export function useTipValue(): string {
  return use(TipValueContext);
}

const HISTORY_KEY = 'tips:history';
const SESSION_KEY = 'tips:session';

// An entry that is not a number reads as never shown and keeps the others.
const tipHistorySchema = z.record(
  z.string(),
  z.number().optional().catch(undefined),
);
type TipHistory = z.infer<typeof tipHistorySchema>;
// A value of the wrong shape reads as a new count, so the next write repairs it.
const tipSessionSchema = z
  .object({ id: z.string().catch(''), n: z.number().catch(0) })
  .catch({ id: '', n: 0 });

function readHistory(): TipHistory {
  try {
    return tipHistorySchema.parse(
      JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '{}'),
    );
  } catch (error) {
    if (isStorageFailure(error)) return {};
    throw error;
  }
}

function writeShown(tipId: string, session: number): void {
  try {
    const history = readHistory();
    history[tipId] = session;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch (error) {
    if (!isStorageFailure(error)) throw error;
  }
}

function resolveSession(chatId: string): number {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    const state =
      raw !== null && raw !== ''
        ? tipSessionSchema.parse(JSON.parse(raw))
        : { id: '', n: 0 };
    if (state.id === chatId) return state.n;
    const n = state.n + 1;
    localStorage.setItem(SESSION_KEY, JSON.stringify({ id: chatId, n }));
    return n;
  } catch (error) {
    if (isStorageFailure(error)) return 0;
    throw error;
  }
}

/**
 * Tips work without storage: a corrupt stored value (SyntaxError), a full
 * quota, or storage the browser denies (a data: URL, blocked site data).
 */
function isStorageFailure(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    error instanceof z.ZodError ||
    (error instanceof DOMException &&
      (error.name === 'QuotaExceededError' || error.name === 'SecurityError'))
  );
}

function staleness(
  tipId: string,
  session: number,
  history: TipHistory,
): number {
  const lastShown = history[tipId];
  if (lastShown === undefined) return Infinity;
  return session - lastShown;
}

async function selectTip<C>(
  tips: Tip<C>[],
  context: C,
  session: number,
): Promise<{ id: string; text: string } | null> {
  const history = readHistory();

  const flags = await Promise.all(tips.map((t) => t.isRelevant(context)));
  const relevant = tips.filter((_, i) => flags[i]);
  if (relevant.length === 0) return null;

  const eligible = relevant.filter(
    (t) => staleness(t.id, session, history) >= t.cooldownSessions,
  );

  const pool = eligible.length > 0 ? eligible : relevant;

  pool.sort(
    (a, b) =>
      staleness(b.id, session, history) - staleness(a.id, session, history),
  );

  const selected = pool[0];
  const text = await selected.content(context);
  return { id: selected.id, text };
}

export function TipProvider<C>({
  tips,
  running,
  chatId,
  context,
  children,
}: {
  tips: Tip<C>[];
  running: boolean;
  chatId: string;
  context: C;
  children: React.ReactNode;
}) {
  const [session] = useState(() => resolveSession(chatId));
  const [tip, setTip] = useState('');
  const [wasRunning, setWasRunning] = useState(running);
  const [runStarts, setRunStarts] = useState(0);
  if (running !== wasRunning) {
    setWasRunning(running);
    if (running) setRunStarts((count) => count + 1);
  }
  const selectingRef = useRef(false);

  const pick = useEffectEvent(() => {
    if (selectingRef.current) return;
    selectingRef.current = true;
    void selectTip(tips, context, session)
      .then((result) => {
        if (result) {
          setTip(result.text);
          writeShown(result.id, session);
        }
      })
      .finally(() => {
        selectingRef.current = false;
      });
  });

  useEffect(() => {
    pick();
  }, [runStarts]);

  return <TipValueContext value={tip}>{children}</TipValueContext>;
}

export function Tips<C>({
  tips,
  context,
  children,
}: PropsWithChildren<{
  tips: Tip<C>[];
  context: C;
}>) {
  const { chatId } = useAgent();
  const { running } = useAgentStatus();
  return (
    <TipProvider
      tips={tips}
      running={running}
      chatId={chatId}
      context={context}
    >
      {children}
    </TipProvider>
  );
}
