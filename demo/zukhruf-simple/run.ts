import type { SessionStreamEvent } from 'eve/client';
import { parseArgs } from 'node:util';
import pg from 'pg';

import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';

import { operator } from './agent/lib/operator.ts';

const env = process.env;
const origin = env.EVE_URL ?? 'http://127.0.0.1:3000';
const person = {
  username: env.SIMPLE_USER ?? 'local',
  password: env.SIMPLE_PASSWORD ?? '',
};
const input =
  parseArgs({ allowPositionals: true }).positionals.join(' ') ||
  'Open https://googlechromelabs.github.io/webmcp-tools/demos/explainer/ and use its WebMCP tools to find available appointments on September 15, 2026. Do not book one.';

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 2,
  application_name: 'zukhruf-simple-run',
});
const client = operatorClient(operator, origin);
const stopping = new AbortController();
process.once('SIGINT', () => stopping.abort());

try {
  await using mirror = await SessionMirror.open({ pool, client });
  const conversation = { chatId: crypto.randomUUID(), userId: person.username };
  console.log(`[chat ${conversation.chatId}]`);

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
  for await (const event of session.stream({
    startIndex: 0,
    signal: stopping.signal,
  })) {
    print(event);
    if (event.type === 'turn.settled') break;
  }
  console.log();
} finally {
  await pool.end();
}

function print(event: SessionStreamEvent) {
  if (event.type === 'content.delta') process.stdout.write(event.data.delta);
  if (event.type === 'call.requested') {
    console.log(`\n[call] ${event.data.capability.name}`);
  }
}
