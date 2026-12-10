import { parseArgs } from 'node:util';

import { AgentRuntime } from '@deepagents/agent';

import declaration from './agent.ts';
import stack from './stack.ts';

const input =
  parseArgs({ allowPositionals: true }).positionals.join(' ') ||
  'Delegate to the specialist: list the numbers 1 through 20, one per line, each with a one-word note.';

const runtime = new AgentRuntime(declaration);
await using host = await runtime.initialize(stack);

const conversation = {
  chatId: `cli-${crypto.randomUUID()}`,
  userId: process.env.USER ?? 'local',
};
await using worker = await host.work({ concurrency: 4 });

const statusAbort = new AbortController();
const rootIdleAgain = Promise.withResolvers<void>();
const statusLog = (async () => {
  let rootTurns = 0;
  try {
    for await (const change of await host.subscribeConversationStatus(
      statusAbort.signal,
    )) {
      if (change.type !== 'change') continue;
      const isRoot = change.conversation.chatId === conversation.chatId;
      const flags =
        change.status.type === 'active' && change.status.activeFlags.length > 0
          ? ` [${change.status.activeFlags.join(', ')}]`
          : '';
      console.log(
        `[status] ${isRoot ? '/root' : change.conversation.chatId} ${change.status.type}${flags}`,
      );
      if (!isRoot) continue;
      if (change.status.type === 'active') rootTurns += 1;
      if (change.status.type === 'idle' && rootTurns > 0) {
        rootIdleAgain.resolve();
      }
    }
  } catch (error) {
    if (!(Error.isError(error) && error.name === 'AbortError')) throw error;
  }
})();

const first = await host.enqueue(conversation, {
  message: {
    id: crypto.randomUUID(),
    role: 'user',
    parts: [{ type: 'text', text: input }],
  },
  trigger: 'submit-message',
});
console.log(
  `\n[root turn ${first.id} enqueued] reading a few chunks, then detaching…\n`,
);

const reader = first.stream.getReader();
const deltas = await printTextDeltas(reader, 5);
await reader.cancel();
console.log(
  `\n\n[detached after ${deltas} chunks] the root keeps running: it spawns the specialist in a separate chat and waits for its FINAL_ANSWER with wait_agent.\n`,
);

const resumed = await host.observe(conversation).resume();
if (!resumed) {
  throw new Error('resume() found no active stream — durability broken');
}
console.log(
  '[reconnected via resume()] replaying the root turn from chunk 0, then tailing to completion:\n',
);
await printTextDeltas(resumed.getReader(), Infinity);

await rootIdleAgain.promise;
statusAbort.abort();
await statusLog;
console.log(
  `\n[done] the specialist's FINAL_ANSWER was consumed inside the root turn; root and specialist used independent histories, streams, mailboxes, and queue keys. The root chat's container keeps running after this process ends (docker ps --filter label=deepagents.sandbox.chat=${conversation.chatId}).\n`,
);

/** Prints up to `limit` text deltas from `source`; returns how many it printed. */
async function printTextDeltas(source: typeof reader, limit: number) {
  let printed = 0;
  while (printed < limit) {
    const { done, value } = await source.read();
    if (done) break;
    if (value.type === 'text-delta') {
      process.stdout.write(value.delta);
      printed += 1;
    }
  }
  return printed;
}
