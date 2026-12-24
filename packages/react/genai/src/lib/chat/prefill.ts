import { z } from 'zod';

import { onStoredDraftsCleared } from '@deepagents/react-input/browser';

import { uploadReceiptSchema } from './zukhruf-protocol.ts';

const pendingPrefillSchema = z.strictObject({
  /** The text the model reads, such as react-input's `submission.prompt`. */
  prompt: z.string(),
  /**
   * The user's words, such as react-input's `submission.persistedPrompt`,
   * which the user bubble draws.
   */
  persistedPrompt: z.string(),
  targetChatId: z.string(),
  /** The id the prefill's message is sent under, the same on every attempt. */
  messageId: z.string(),
  /**
   * Receipts of the files uploaded under `targetChatId`, sent as the
   * message's `metadata.uploads`, as a submit with files sends them.
   */
  uploads: z.array(uploadReceiptSchema),
  /**
   * The host's metadata for the message, as `ChatSubmission.metadata`; the
   * package's own `uploads` and `persistedPrompt` keys win over it.
   */
  metadata: z.record(z.string(), z.json()).optional(),
});

export type PendingPrefill = z.infer<typeof pendingPrefillSchema>;

const STORAGE_KEY = 'pending-chat-prefill';

export function readPrefill(): PendingPrefill | null {
  const raw = sessionStorage.getItem(STORAGE_KEY);
  if (raw === null || raw === '') return null;
  try {
    return pendingPrefillSchema.parse(JSON.parse(raw));
  } catch {
    sessionStorage.removeItem(STORAGE_KEY);
    return null;
  }
}

/**
 * Keeps a question for the chat `targetChatId` until that chat's transport
 * accepts it. It lives in `sessionStorage`, so a reload keeps it, and a `File`
 * cannot: upload the files first with the transport's
 * `uploadFile(targetChatId, file)` and pass the receipts as `uploads`.
 */
export function writePrefill({
  uploads = [],
  ...data
}: Omit<PendingPrefill, 'messageId' | 'uploads'> & {
  uploads?: PendingPrefill['uploads'];
}) {
  const prefill: PendingPrefill = {
    ...data,
    uploads,
    messageId: crypto.randomUUID(),
  };
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(prefill));
}

export function clearPrefill() {
  sessionStorage.removeItem(STORAGE_KEY);
}

// A pending prefill lives only while no AgentProvider for its chat is mounted,
// so its owner, not the provider, hears the sign-out clear.
onStoredDraftsCleared(clearPrefill);
