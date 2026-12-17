import type { SessionStreamEvent } from 'eve/client';
import { parseArgs } from 'node:util';
import pg from 'pg';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';

import { operator } from './agent/lib/operator.ts';

const env = process.env;
const origin = env.EVE_URL ?? 'http://127.0.0.1:3000';
const person = {
  username: env.DURABLE_USER ?? 'local',
  password: env.DURABLE_PASSWORD ?? '',
};
const input =
  parseArgs({ allowPositionals: true }).positionals.join(' ') ||
  'Delegate to the specialist: list the numbers 1 through 20, one per line, each with a one-word note.';

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 2,
  application_name: 'zukhruf-durable-turns-run',
});
const client = operatorClient(operator, origin);
const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());

try {
  await using mirror = await SessionMirror.open({ pool, client });
  const conversation = { chatId: crypto.randomUUID(), userId: person.username };
  console.log(`[chat ${conversation.chatId}]`);

  const statuses = await mirror.subscribe(stopping.signal);
  const statusLog = (async () => {
    const active = new Set<string>();
    let rootStarted = false;
    for await (const event of statuses) {
      if (event.type !== 'change') continue;
      let path: string | undefined;
      if (event.conversation.chatId === conversation.chatId) {
        path = '/root';
      } else if (event.child?.treeId === conversation.chatId) {
        path = event.child.path;
      }
      if (path === undefined) continue;
      const flags =
        event.status.type === 'active' && event.status.activeFlags.length > 0
          ? ` [${event.status.activeFlags.join(', ')}]`
          : '';
      console.log(`[status] ${path} ${event.status.type}${flags}`);
      if (event.status.type === 'active') active.add(path);
      else active.delete(path);
      if (path === '/root' && event.status.type === 'active')
        rootStarted = true;
      if (rootStarted && active.size === 0) return;
    }
  })();

  const sent = await fetch(`${origin}/session/${conversation.chatId}`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${btoa(`${person.username}:${person.password}`)}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sessionId: conversation.chatId,
      trigger: 'submit-message',
      message: {
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: input }],
      },
    }),
  });
  if (sent.status !== 202) {
    throw new Error(`the message was refused: ${await sent.text()}`);
  }

  const { sessionId } = await mirror.session(conversation);
  const session = client.sessions.attach(sessionId);
  console.log('[root turn sent] reading until it waits on the specialist…');
  for await (const event of session.stream({ signal: stopping.signal })) {
    print(event);
    if (requested(event) === 'wait_agent' || event.type === 'turn.settled')
      break;
  }
  console.log(
    '\n[detached] the root keeps running: it waits for the specialist, which runs in its own session and sandbox.\n',
  );

  console.log('[re-attached] replaying the root session from line 0:\n');
  for await (const event of session.stream({
    startIndex: 0,
    signal: stopping.signal,
  })) {
    print(event);
    if (event.type === 'turn.settled') break;
  }

  await statusLog;
  console.log(
    "\n[done] the specialist's FINAL_ANSWER reached the root's mailbox inside the root turn; root and specialist kept their own sessions, histories and sandboxes.",
  );
} finally {
  await pool.end();
}

/** The tool a `call.requested` event asks for. */
function requested(event: SessionStreamEvent) {
  return event.type === 'call.requested'
    ? event.data.capability.name
    : undefined;
}

function print(event: SessionStreamEvent) {
  if (event.type === 'content.delta') process.stdout.write(event.data.delta);
  const tool = requested(event);
  if (tool !== undefined) console.log(`\n[call] ${tool}`);
}
