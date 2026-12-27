import type { StreamPart } from './types.ts';

export type { StreamPart } from './types.ts';

export type StreamStatus =
  'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ListStreamIdsOptions {
  status?: StreamStatus;
  /** Only stream ids that start with this literal, case-sensitive prefix. */
  prefix?: string;
}

export interface StreamData {
  id: string;
  status: StreamStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  cancelRequestedAt: number | null;
  error: string | null;
}

export type StreamUpdate = Partial<Omit<StreamData, 'id' | 'createdAt'>>;

export type StreamUpdater = (
  stream: Readonly<StreamData>,
) => StreamUpdate | undefined;

export interface StreamUpdateResult {
  stream: StreamData;
  updated: boolean;
}

export interface StreamChunkData {
  streamId: string;
  seq: number;
  data: StreamPart;
  createdAt: number;
}

export interface StreamFailure {
  streamId: string;
  error: string;
}

export function collectStreamFailures(
  chunks: StreamChunkData[],
): StreamFailure[] {
  const failures = new Map<string, string>();
  for (const chunk of chunks) {
    if (failures.has(chunk.streamId)) continue;
    if (chunk.data.type === 'error') {
      failures.set(chunk.streamId, chunk.data.errorText);
    } else if (
      chunk.data.type === 'finish' &&
      chunk.data.finishReason === 'interrupted'
    ) {
      failures.set(
        chunk.streamId,
        'Model stream interrupted before completion.',
      );
    }
  }

  return [...failures].map(([streamId, error]) => ({ streamId, error }));
}
