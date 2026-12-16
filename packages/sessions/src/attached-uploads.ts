import type { UIMessage } from 'ai';

import { isRecord } from '@deepagents/context';

/** One entry of `message.metadata.uploads`: the upload receipt the composer sends back. */
export interface AttachedUpload {
  path: string;
  name: string;
  mediaType: string;
  size: number;
}

export function attachedUploads(message: UIMessage): AttachedUpload[] {
  if (!isRecord(message.metadata) || !Array.isArray(message.metadata.uploads)) {
    return [];
  }
  return message.metadata.uploads.filter(isAttachedUpload);
}

function isAttachedUpload(value: unknown): value is AttachedUpload {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    typeof value.name === 'string' &&
    typeof value.mediaType === 'string' &&
    typeof value.size === 'number'
  );
}
