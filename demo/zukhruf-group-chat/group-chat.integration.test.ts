import { Command, ExitError } from '@zukhruf/process';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { type UIMessage, isTextUIPart, isToolUIPart } from 'ai';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import { SessionMirror, operatorClient } from '@deepagents/eve/mirror';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const person = { username: 'ada', password: 'group-chat-test' };
const operator = { username: 'operator', password: 'operator-test' };
/** The manager's environment, as `agent/lib/manager.ts` names it. */
const namespace = 'zukhruf-group-chat';

/** A node script of the demo, as its README runs it. */
function script(file: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  return new Command(
    process.execPath,
    [join(import.meta.dirname, file), ...args],
    { env, clock: globalThis, name: file },
  );
}

/** The demo as its README runs it: the tables set up, the app served by `eve start` with the scripted models, each of its processes running the mirror's leader. */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const database = resources.use(await worldDatabase(signal));
    const setupEnv = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'group-chat-test-1',
      GROUP_CHAT_USER: person.username,
      GROUP_CHAT_PASSWORD: person.password,
      OPERATOR_PASSWORD: operator.password,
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
    const pool = new pg.Pool({
      connectionString: database.connectionString,
      max: 2,
    });
    resources.defer(() => pool.end());
    const mirror = resources.use(
      await SessionMirror.open({
        pool,
        client: operatorClient(operator, origin),
      }),
    );
    const moved = resources.move();
    return {
      env: { ...setupEnv, EVE_URL: origin },
      mirror,
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

/**
 * The sandbox chat of each session of the chat's tree, by its path: the
 * manager's is its eve session's id, and a participant's chat id is its
 * session's.
 */
async function sessions(mirror: SessionMirror, chatId: string) {
  const { sessionId } = await mirror.session({
    chatId,
    userId: person.username,
  });
  const members = await mirror.members(await mirror.thread(sessionId));
  return new Map(
    members.map((thread) => [
      thread.path.toString(),
      thread.parentChatId === null ? sessionId : thread.conversation.chatId,
    ]),
  );
}

/** The chat of the session at `path` of the tree. */
function sessionAt(tree: ReadonlyMap<string, string>, path: string): string {
  const session = tree.get(path) ?? '';
  assert.notEqual(session, '', `no ${path} in ${[...tree.keys()].join(', ')}`);
  return session;
}

/** Removes the sandbox of every session of the chat's tree, each by its name. */
async function removeSandboxes(mirror: SessionMirror, chatId: string) {
  const environment = new DockerSandboxEnvironment({ namespace });
  for (const sandboxChat of (await sessions(mirror, chatId)).values()) {
    await environment.delete({ chatId: sandboxChat, userId: person.username });
  }
}

/** The paths of the tree whose sessions have a container in the namespace, running or stopped. */
async function containerPaths(tree: ReadonlyMap<string, string>) {
  const client = await new DockerTestbed({
    environment: process.env,
  }).client();
  const chats = new Set(
    (
      await client.containers.list({
        all: true,
        filters: { label: [`deepagents.sandbox.namespace=${namespace}`] },
      })
    ).map((container) => container.Labels?.['deepagents.sandbox.chat']),
  );
  return [...tree].filter(([, chat]) => chats.has(chat)).map(([path]) => path);
}

function text(message: UIMessage): string {
  return message.parts
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

test('run.ts: the manager gives the floor to community, environment and budget in turn, each with the whole transcript in its task; each answers without a tool call; the transcript in the manager sandbox holds every contribution once, the final answer lists the speakers in order, and every session has a container, the tool-less participants too', async (t) => {
  await using app = await served(t.signal);
  const proposal = 'Build a park with a wetland boardwalk on $2 million.';
  await using cleanup = new AsyncDisposableStack();

  const run = await script('run.ts', app.env, [proposal]).run({
    signal: t.signal,
  });

  const chatId = /^\[chat (?<id>[^\]]+)\]$/m.exec(run.stdout)?.groups?.id ?? '';
  assert.notEqual(chatId, '', run.output);
  cleanup.defer(() => removeSandboxes(app.mirror, chatId));
  assert.equal(run.exitCode, 0, run.output);
  // A status change can print in the middle of a line of streamed text.
  assert.deepEqual(
    run.stdout.match(/\[status\] \S+ \S+/g),
    [
      '[status] /root active',
      '[status] /root/community active',
      '[status] /root/community idle',
      '[status] /root/environment active',
      '[status] /root/environment idle',
      '[status] /root/budget active',
      '[status] /root/budget idle',
      '[status] /root idle',
    ],
    run.output,
  );

  const conversation = { chatId, userId: person.username };
  assert.deepEqual(
    (await app.mirror.read(conversation)).messages.map((message) => [
      message.role,
      text(message),
    ]),
    [
      ['user', proposal],
      ['assistant', 'Speakers in order: community, environment, budget'],
    ],
  );

  const tree = await sessions(app.mirror, chatId);
  const contributions = [
    'community speaks after 0 contributions',
    'environment speaks after 1 contributions',
    'budget speaks after 2 contributions',
  ];
  const spoken: Array<{ toolCalls: unknown[]; answers: string[] }> = [];
  for (const speaker of ['community', 'environment', 'budget']) {
    const { messages } = await app.mirror.read({
      chatId: sessionAt(tree, `/root/${speaker}`),
      userId: person.username,
    });
    spoken.push({
      toolCalls: messages.flatMap(({ parts }) => parts.filter(isToolUIPart)),
      answers: messages.filter(({ role }) => role === 'assistant').map(text),
    });
  }
  assert.deepEqual(
    spoken,
    contributions.map((contribution) => ({
      toolCalls: [],
      answers: [contribution],
    })),
  );

  const environment = new DockerSandboxEnvironment({ namespace });
  await using manager = await environment.resume({
    chatId: sessionAt(tree, '/root'),
    userId: person.username,
  });
  assert.equal(
    await manager.readTextFile({ path: '/workspace/transcript.md' }),
    [
      '# Group chat',
      '',
      '## Proposal',
      '',
      proposal,
      '',
      '## Public discussion',
      '',
      '### 1. community',
      '',
      contributions[0],
      '',
      '### 2. environment',
      '',
      contributions[1],
      '',
      '### 3. budget',
      '',
      contributions[2],
      '',
    ].join('\n'),
  );

  // eve prepares a session's sandbox when the session starts, so a
  // participant with no tools still gets a container.
  assert.deepEqual(await containerPaths(tree), [
    '/root',
    '/root/community',
    '/root/environment',
    '/root/budget',
  ]);
});
