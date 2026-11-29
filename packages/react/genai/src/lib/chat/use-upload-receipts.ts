import { useMemo } from 'react';

import { useAgentMessages } from './agent-context.tsx';
import { extractUploads } from './upload-receipts.ts';
import type { UploadReceipt } from './zukhruf-protocol.ts';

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
