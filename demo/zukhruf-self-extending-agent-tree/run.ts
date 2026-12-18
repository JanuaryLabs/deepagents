import { parseArgs } from 'node:util';
import pg from 'pg';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';

import { operator } from './agent/lib/operator.ts';

/*
 * Ledger (#8799): the send, the status feed and the stream are copied from
 * demo/zukhruf-durable-turns/run.ts without its detach and re-attach;
 * demo/zukhruf-group-chat/run.ts holds another copy. Mirror every fix in all
 * three copies and name them in the commit.
 */
const env = process.env;
const origin = env.EVE_URL ?? 'http://127.0.0.1:3000';
const person = {
  username: env.TREE_USER ?? 'local',
  password: env.TREE_PASSWORD ?? '',
};
const input =
  parseArgs({ allowPositionals: true }).positionals.join(' ') ||
  'Build a TypeScript API with Hono. Use a reusable hono skill; commission it if missing.';

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 2,
  application_name: 'zukhruf-self-extending-agent-tree-run',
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
      console.log(`[status] ${path} ${event.status.type}`);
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
  for await (const event of client.sessions
    .attach(sessionId)
    .stream({ signal: stopping.signal })) {
    if (event.type === 'content.delta') process.stdout.write(event.data.delta);
    if (event.type === 'call.requested')
      console.log(`\n[call] ${event.data.capability.name}`);
    if (event.type === 'turn.settled') break;
  }

  await statusLog;
} finally {
  await pool.end();
}
