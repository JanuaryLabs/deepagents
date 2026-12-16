import { calls } from 'eve/events';

import { hint } from '@deepagents/context';
import { reminderInstructions } from '@deepagents/eve/instructions';

/** Every turn reminds to keep answers short; a turn that pinged also hints to read the result. */
export default reminderInstructions((ctx) => {
  if (!ctx.turn) return [];
  const pinged = calls(ctx.view, { name: 'ping', turnId: ctx.turn.id }).some(
    (call) => call.state === 'completed',
  );
  return pinged
    ? ['Keep answers short.', hint('Read the ping result first.')]
    : ['Keep answers short.'];
});
