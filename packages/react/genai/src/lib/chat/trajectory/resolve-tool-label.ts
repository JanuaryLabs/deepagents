import type { ToolUIPart } from 'ai';

import type { GenaiMessages } from '../../i18n/messages.ts';
import type { GenaiTranslate } from '../../i18n/provider.tsx';
import type { ComponentRegistry, ToolLabel } from '../../tools/registry.ts';
import type { UploadReceipt } from '../zukhruf-chat-transport.ts';

type ReadUploadStatus = Parameters<
  GenaiMessages['steps.readUpload']
>[0]['status'];

function readUploadStatus(state: ToolUIPart['state']): ReadUploadStatus {
  switch (state) {
    case 'output-available':
      return 'complete';
    case 'output-error':
    case 'output-denied':
      return 'error';
    case 'input-streaming':
    case 'input-available':
    case 'approval-requested':
    case 'approval-responded':
      return 'running';
  }
}

/**
 * The upload a call reads: the receipt whose path equals a top-level string
 * value of its input. The model is told each upload's path verbatim, so the
 * match is by value, whatever the tool is named.
 */
function findReadUpload(
  input: unknown,
  receipts: ReadonlyMap<string, UploadReceipt>,
) {
  if (typeof input !== 'object' || input === null) return undefined;
  for (const value of Object.values(input)) {
    const receipt = typeof value === 'string' ? receipts.get(value) : undefined;
    if (receipt) return receipt;
  }
  return undefined;
}

/**
 * A static tool step's label: the host's label, which gets the upload the
 * call reads; when it gives none, for a read of an attachment, its name; else
 * none, and the step draws its call line.
 */
export function resolveToolLabel(
  part: ToolUIPart,
  toolEntry: ComponentRegistry[string] | undefined,
  receipts: ReadonlyMap<string, UploadReceipt>,
  t: GenaiTranslate,
): ToolLabel | undefined {
  const upload = findReadUpload(part.input, receipts);
  const hostLabel = toolEntry?.label?.(part, upload);
  if (hostLabel) return hostLabel;
  if (!upload) return undefined;
  return {
    kind: 'sentence',
    text: t('steps.readUpload', {
      name: upload.name,
      status: readUploadStatus(part.state),
    }),
  };
}
