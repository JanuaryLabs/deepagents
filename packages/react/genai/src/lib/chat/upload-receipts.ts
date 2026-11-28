import type { UIMessage } from 'ai';
import { useMemo } from 'react';

import { isRecord } from '@deepagents/context/browser';

import { useAgentMessages } from './agent-context.tsx';
import {
  type UploadReceipt,
  uploadReceiptSchema,
} from './zukhruf-chat-transport.ts';

/** The upload receipts a submit stored in the message's `metadata.uploads`. */
export function extractUploads(message: UIMessage): UploadReceipt[] {
  const raw = isRecord(message.metadata) ? message.metadata.uploads : undefined;
  return Array.isArray(raw)
    ? raw.flatMap((value) => {
        const receipt = uploadReceiptSchema.safeParse(value);
        return receipt.success ? [receipt.data] : [];
      })
    : [];
}

/**
 * Every file the user attached in this chat, by the sandbox path the model
 * reads it at. A read in a later turn can target an earlier turn's upload.
 */
export function useUploadReceipts(): ReadonlyMap<string, UploadReceipt> {
  const { messages } = useAgentMessages();
  return useMemo(
    () =>
      new Map(
        messages
          .filter((message) => message.role === 'user')
          .flatMap(extractUploads)
          .map((receipt) => [receipt.path, receipt]),
      ),
    [messages],
  );
}
