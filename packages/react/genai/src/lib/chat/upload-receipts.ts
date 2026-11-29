import type { UIMessage } from 'ai';

import { isRecord } from '@deepagents/context/browser';
import type { ComposerUploadedFile } from '@deepagents/react-input/browser';

import { type UploadReceipt, uploadReceiptSchema } from './zukhruf-protocol.ts';

/** A receipt as the composer draws and sends it again: the receipt's `path` is its id. */
export function toUploadedFile({
  path,
  ...receipt
}: UploadReceipt): ComposerUploadedFile {
  return { id: path, ...receipt };
}

/** Parses an uploaded file back into its receipt: a draft read back from storage is untrusted. */
export function toUploadReceipt({
  id,
  ...file
}: ComposerUploadedFile): UploadReceipt {
  return uploadReceiptSchema.parse({ path: id, ...file });
}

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
