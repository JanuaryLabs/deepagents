import { Command, ExitError } from '@zukhruf/process';
import { type UIMessage, isTextUIPart } from 'ai';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

const person = { username: 'ada', password: 'durable-test' };
const authorization = `Basic ${Buffer.from(`${person.username}:${person.password}`).toString('base64')}`;

/** A node script of the demo, as its README runs it. */
function script(file: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  return new Command(
    process.execPath,
    [join(import.meta.dirname, file), ...args],
    { env, clock: globalThis, name: file },
  );
}

/** The demo as its README runs it: the tables set up, the app served by `eve start` with the scripted models, and the mirror beside it. */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const database = resources.use(await worldDatabase(signal));
    const setupEnv = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'durable-turns-test-1',
      DURABLE_USER: person.username,
      DURABLE_PASSWORD: person.password,
      OPERATOR_PASSWORD: 'operator-test',
    };
    const setup = await script('setup.ts', setupEnv).run({ signal });
    if (setup.exitCode !== 0) throw new ExitError('setup.ts', setup);
    const app = resources.use(
      await buildEveApp(
        {
          root: import.meta.dirname,
          overlays: [join(import.meta.dirname, 'scripted')],
        },
        { env: setupEnv, skipSandboxPrewarm: false, signal },
      ),
    );
    const { origin } = resources.use(await app.serve(setupEnv, signal));
    const env = { ...setupEnv, EVE_URL: origin };
    resources.use(
      await script('mirror.ts', env).start({
        ready: { line: 'mirror running' },
        signal,
      }),
    );
    const moved = resources.move();
    return {
      origin,
      env,
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

const chatSchema = z.looseObject({ messages: z.array(z.custom<UIMessage>()) });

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

test(
  "run.ts: the root spawns the specialist and waits for it, its stream detaches and re-attaches to the turn's end, the specialist's answer reaches the root through its mailbox in that turn, and the status feed shows both go active, then idle",
  { timeout: 600_000 },
  async (t) => {
    await using app = await served(t.signal);
    const task = 'Explain strict FIFO queues';

    const run = await script('run.ts', app.env, [task]).run({
      signal: t.signal,
    });

    assert.equal(run.exitCode, 0, run.output);
    // A status change can print in the middle of a line of streamed text.
    assert.deepEqual(
      run.stdout.match(/\[status\] \S+ \S+/g),
      [
        '[status] /root active',
        '[status] /root/fifo active',
        '[status] /root/fifo idle',
        '[status] /root idle',
      ],
      run.output,
    );
    const answer = `Specialist answered:\n/root/fifo FINAL_ANSWER: Strict FIFO: ${task}`;
    const reattached = run.stdout.slice(run.stdout.indexOf('[re-attached]'));
    assert.match(reattached, /\[call\] spawn_agent\n/, run.output);
    assert.match(reattached, /\[call\] wait_agent\n/, run.output);
    assert.ok(reattached.includes(answer), run.output);

    const chatId = /^\[chat (?<id>[^\]]+)\]$/m.exec(run.stdout)?.groups?.id;
    assert.ok(chatId, run.output);
    assert.deepEqual(await chat(app.origin, chatId), [
      ['user', task],
      ['assistant', answer],
    ]);
  },
);
