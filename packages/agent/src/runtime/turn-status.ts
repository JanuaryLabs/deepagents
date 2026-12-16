import type { StreamStatus } from '@deepagents/context';
import type { SessionTurnStatus } from '@deepagents/sessions';

/** A turn stream's status in the words of the session read. */
export const turnStatusOf: Record<StreamStatus, SessionTurnStatus> = {
  completed: 'completed',
  failed: 'failed',
  cancelled: 'interrupted',
  running: 'inProgress',
  // A stream that is queued while its turn already holds messages was reopened, by a regenerate or an approval continuation.
  queued: 'inProgress',
};
