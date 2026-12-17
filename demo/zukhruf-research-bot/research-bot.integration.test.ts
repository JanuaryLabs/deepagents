import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, isReasoningUIPart, isTextUIPart } from 'ai';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { z } from 'zod';

import { PostgresContextStore } from '@deepagents/context';
import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import { PostgresMailboxStore } from '@deepagents/team';

const person = { username: 'ada', password: 'research-test' };
const authorization = `Basic ${Buffer.from(`${person.username}:${person.password}`).toString('base64')}`;

/** A node script of the demo, as its README runs it. */
function script(file: string, env: NodeJS.ProcessEnv) {
  return new Command(process.execPath, [join(import.meta.dirname, file)], {
    env,
    clock: globalThis,
    name: file,
  });
}

/** The demo as its README runs it: the tables set up, the app served by `eve start` with the scripted models, and the mirror beside it. */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const database = resources.use(await worldDatabase(signal));
    const env = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'research-bot-test-1',
      RESEARCH_USER: person.username,
      RESEARCH_PASSWORD: person.password,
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
    const pool = new pg.Pool({
      connectionString: database.connectionString,
      max: 1,
    });
    resources.defer(() => pool.end());
    const mailbox = await PostgresMailboxStore.open({ pool });
    const chats = await PostgresContextStore.open({ pool });
    const moved = resources.move();
    return {
      origin,
      mailbox,
      chats,
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

const chatSchema = z.looseObject({ messages: z.array(z.custom<UIMessage>()) });
const historySchema = z.array(
  z.looseObject({
    chatId: z.string(),
    children: z
      .array(
        z.looseObject({
          chatId: z.string(),
          path: z.string(),
          declarationName: z.string(),
          state: z.string(),
        }),
      )
      .optional(),
  }),
);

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

/**
 * Each line a team child reasoned in its chat, as the mirror holds it; the
 * person's `GET /session/:chatId` reads root chats only.
 */
async function reasoned(store: PostgresContextStore, chatId: string) {
  return (await store.getMessages(chatId)).flatMap(({ data }) =>
    z
      .custom<UIMessage>()
      .parse(data)
      .parts.filter(isReasoningUIPart)
      .flatMap((part) => part.text.split('\n')),
  );
}

/** The subagents of the chat as `GET /history` lists them to the person. */
async function children(origin: string, chatId: string) {
  const response = await fetch(`${origin}/history`, {
    headers: { authorization },
  });
  assert.equal(response.status, 200, await response.clone().text());
  const item = historySchema
    .parse(await response.json())
    .find((listed) => listed.chatId === chatId);
  return item?.children ?? [];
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
  "a research query spawns a planner in its own chat, the planner spawns three researchers, each researcher's finding reaches the planner once, mid-turn or in its mailbox, and reaches the root, and the root reports the findings on the person's next turn",
  { timeout: 600_000 },
  async (t) => {
    await using app = await served(t.signal);
    const research = randomUUID();

    await send(app.origin, research, 'Research: grid storage');
    await waitFor(
      async () => {
        assert.deepEqual(await chat(app.origin, research), [
          ['user', 'Research: grid storage'],
          ['assistant', 'Planning and research are running in the background.'],
        ]);
      },
      { signal: t.signal, interval: 500 },
    );

    // Each child settles by its final answer in its parent's mailbox, which
    // the mirror writes with the child's completed turn; no agent waits.
    const tree = await waitFor(
      async () => {
        const listed = await children(app.origin, research);
        assert.deepEqual(
          listed
            .map(({ path, declarationName, state }) => [
              path,
              declarationName,
              state,
            ])
            .sort(),
          [
            ['/root/plan', 'planner', 'completed'],
            ['/root/plan/source-1', 'researcher', 'completed'],
            ['/root/plan/source-2', 'researcher', 'completed'],
            ['/root/plan/source-3', 'researcher', 'completed'],
          ],
        );
        return listed;
      },
      { signal: t.signal, interval: 500 },
    );

    const plan = tree.find(({ path }) => path === '/root/plan');
    assert.ok(plan);
    // A finding that settles before the planner's last model call is handed
    // to that call, as Codex drains pending input before each sampling
    // request; one that settles later waits in the mailbox for the planner's
    // next turn. Either way it reaches the planner once.
    const handedMidTurn = await reasoned(app.chats, plan.chatId);
    const leftForNextTurn = await app.mailbox.drain({
      chatId: plan.chatId,
      userId: person.username,
    });
    assert.deepEqual(
      [
        ...handedMidTurn,
        ...leftForNextTurn.map(
          ({ type, metadata, content }) =>
            `${String(metadata?.authorPath)} ${type}: ${content}`,
        ),
      ].sort(),
      [
        '/root/plan/source-1 FINAL_ANSWER: Finding 1: grid storage',
        '/root/plan/source-2 FINAL_ANSWER: Finding 2: grid storage',
        '/root/plan/source-3 FINAL_ANSWER: Finding 3: grid storage',
      ],
    );

    await send(app.origin, research, 'Report');
    await waitFor(
      async () => {
        assert.deepEqual((await chat(app.origin, research)).slice(2), [
          ['user', 'Report'],
          [
            'assistant',
            [
              'Report:',
              '/root/plan FINAL_ANSWER: Dispatched three angles on: grid storage',
              '/root/plan/source-1 MESSAGE: Finding 1: grid storage',
              '/root/plan/source-2 MESSAGE: Finding 2: grid storage',
              '/root/plan/source-3 MESSAGE: Finding 3: grid storage',
            ].join('\n'),
          ],
        ]);
      },
      { signal: t.signal, interval: 500 },
    );
  },
);
