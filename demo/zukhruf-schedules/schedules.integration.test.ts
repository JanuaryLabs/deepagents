import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, isTextUIPart } from 'ai';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

const person = { username: 'grace', password: 'schedules-test' };
const authorization = `Basic ${Buffer.from(`${person.username}:${person.password}`).toString('base64')}`;

/** A node script of the demo, as its README runs it. */
function script(file: string, env: NodeJS.ProcessEnv) {
  return new Command(process.execPath, [join(import.meta.dirname, file)], {
    env,
    clock: globalThis,
    name: file,
  });
}

/** The demo as its README runs it: the tables set up, the app served by `eve start` with the scripted model, and the mirror beside it. */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const database = resources.use(await worldDatabase(signal));
    const env = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'schedules-test-1',
      SCHEDULES_USER: person.username,
      SCHEDULES_PASSWORD: person.password,
      OPERATOR_PASSWORD: 'operator-test',
    };
    const setup = await script('setup.ts', env).run({ signal });
    if (setup.exitCode !== 0) throw new ExitError('setup.ts', setup);
    const app = resources.use(
      await buildEveApp(
        {
          root: import.meta.dirname,
          overlays: [join(import.meta.dirname, 'scripted')],
        },
        { env, skipSandboxPrewarm: false, signal },
      ),
    );
    const { origin } = resources.use(await app.serve(env, signal));
    resources.use(
      await script('mirror.ts', { ...env, EVE_URL: origin }).start({
        ready: { line: 'mirror running' },
        signal,
      }),
    );
    const moved = resources.move();
    return {
      origin,
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

const chatSchema = z.looseObject({ messages: z.array(z.custom<UIMessage>()) });
const historySchema = z.array(z.looseObject({ chatId: z.string() }));

function text(message: UIMessage): string {
  return message.parts
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

/** Each message of the chat as `[role, text]`, as `GET /session/:chatId` reads it to the person. */
async function chat(origin: string, chatId: string) {
  const response = await fetch(`${origin}/session/${chatId}`, {
    headers: { authorization },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return chatSchema
    .parse(await response.json())
    .messages.map((message) => [message.role, text(message)]);
}

/** The chat ids `GET /history` lists to the person. */
async function history(origin: string) {
  const response = await fetch(`${origin}/history`, {
    headers: { authorization },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return historySchema.parse(await response.json()).map(({ chatId }) => chatId);
}

async function send(origin: string, chatId: string, message: string) {
  const response = await fetch(`${origin}/session/${chatId}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: chatId,
      message: {
        id: randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: message }],
      },
      trigger: 'submit-message',
    }),
  });
  assert.equal(response.status, 202, await response.clone().text());
}

test(
  "a task the person schedules in a chat starts a new chat in their history when it falls due, with the scheduled message and the agent's answer",
  {
    timeout: 600_000,
  },
  async (t) => {
    await using app = await served(t.signal);
    const asking = randomUUID();

    await send(app.origin, asking, 'In a minute: water the plants');
    await waitFor(
      async () => {
        assert.deepEqual(await chat(app.origin, asking), [
          ['user', 'In a minute: water the plants'],
          ['assistant', 'Scheduled.'],
        ]);
      },
      { signal: t.signal, interval: 500 },
    );

    const scheduled = await waitFor(
      async () => {
        const started = (await history(app.origin)).filter(
          (chatId) => chatId !== asking,
        );
        assert.equal(started.length, 1, JSON.stringify(started));
        const [chatId = ''] = started;
        assert.deepEqual(await chat(app.origin, chatId), [
          ['user', 'Scheduled task: water the plants'],
          ['assistant', 'Done: water the plants'],
        ]);
        return chatId;
      },
      { signal: t.signal, interval: 1_000 },
    );
    assert.deepEqual(
      (await history(app.origin)).sort(),
      [asking, scheduled].sort(),
    );
  },
);
