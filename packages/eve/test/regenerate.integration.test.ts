import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { PostgresStore } from '@zukhruf/mutex/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/postgres';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { type UIMessage, isTextUIPart } from 'ai';
import { Client, type ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';

import { PostgresContextStore } from '@deepagents/context';
import { SessionMirror } from '@deepagents/eve/mirror';
import {
  RegenerateRefusedError,
  openRegenerateMarks,
  regenerate,
  regenerateMarksDeclaration,
} from '@deepagents/eve/regenerate';
import { PostgresDeletedConversationStore } from '@deepagents/sessions';

import {
  builtApp,
  credentials,
  facts,
  settled,
  startedEve,
  worldDatabase,
  worldEnv,
} from './eve-app.ts';

const testbed = new DockerTestbed({ environment: process.env });

/**
 * A pool on the test's database with the mirror's, the chat store's, the
 * tombstones' and the marks' tables and the leader lock, ended on disposal.
 *
 * Ledger (#8799, strike 2): mirrorPool, openMirror, running and the eve
 * client below are copies of the helpers of the same names in
 * test/mirror.integration.test.ts; this mirrorPool also applies the marks'
 * declaration. Mirror every fix in both files until a third test needs them.
 */
async function mirrorPool(connectionString: string) {
  const pool = new pg.Pool({ connectionString, max: 4 });
  const queryable = new NodePostgresQueryable(pool);
  for (const declaration of [
    SessionMirror.declaration(),
    PostgresContextStore.declaration(),
    PostgresDeletedConversationStore.declaration(),
    regenerateMarksDeclaration(),
  ]) {
    await declaration.apply(queryable, { rows: 'keep' });
  }
  await PostgresStore.install(queryable);
  return Object.assign(pool, {
    async [Symbol.asyncDispose]() {
      await pool.end();
    },
  });
}

async function openMirror(pool: pg.Pool, client: Client) {
  return SessionMirror.open({
    pool,
    client,
    store: await PostgresContextStore.open({ pool }),
    tombstones: await PostgresDeletedConversationStore.open({ pool }),
  });
}

function eveClient(origin: string) {
  return new Client({ baseUrl: origin, auth: { basic: credentials } });
}

/** `mirror.run` in this process until disposal. */
function running(mirror: SessionMirror) {
  const stop = new AbortController();
  const run = mirror.run(stop.signal);
  return {
    async [Symbol.asyncDispose]() {
      stop.abort();
      await run.catch(() => undefined);
    },
  };
}

/** The Docker sandbox the fixture's sandbox file builds from `env`, in a namespace of the test's own. */
async function sandboxEnv() {
  const { Labels } = await testbed.defaults();
  const namespace = `eve-test-${randomUUID()}`;
  return {
    env: {
      TEST_SANDBOX_NAMESPACE: namespace,
      TEST_SANDBOX_LABELS: JSON.stringify(Labels),
      TEST_SANDBOX_IDLE_MS: '300000',
    },
    /** Removes every container of the namespace, each by its id. */
    async [Symbol.asyncDispose]() {
      const client = await testbed.client();
      const containers = await client.containers.list({
        all: true,
        filters: { label: [`deepagents.sandbox.namespace=${namespace}`] },
      });
      for (const { Id } of containers) {
        if (Id === undefined) continue;
        await (await client.containers.find(Id))?.remove({ force: true });
      }
    },
  };
}

/** The file the fixture's model appends each prompt it reads to. */
async function recordedPrompts() {
  const directory = await new TemporaryFiles().directory('eve-prompts-');
  const path = join(directory.path, 'prompts.jsonl');
  await writeFile(path, '');
  return {
    path,
    async read(): Promise<LanguageModelV4Prompt[]> {
      return (await readFile(path, 'utf8'))
        .split('\n')
        .filter((line) => line !== '')
        .map((line): LanguageModelV4Prompt => JSON.parse(line));
    },
    async [Symbol.asyncDispose]() {
      await directory[Symbol.asyncDispose]();
    },
  };
}

/** What the model reads of a prompt, past the system messages, one line per message. */
function transcript(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) => {
    if (message.role === 'system') return [];
    const parts = message.content.map((part) => {
      switch (part.type) {
        case 'text':
          return part.text;
        case 'tool-call':
          return `call ${part.toolName}`;
        case 'tool-result':
          return `result ${part.toolName} ${JSON.stringify(part.output)}`;
        default:
          return part.type;
      }
    });
    return [`${message.role}: ${parts.join(' | ')}`];
  });
}

/** The session's facts once `done` holds for them. */
async function factsWhen(
  origin: string,
  sessionId: string,
  done: (all: Awaited<ReturnType<typeof facts>>) => boolean,
  signal: AbortSignal,
) {
  return waitFor(
    async () => {
      const all = await facts(origin, sessionId);
      assert.ok(done(all));
      return all;
    },
    { signal },
  );
}

const settledTurns =
  (count: number) => (all: Awaited<ReturnType<typeof facts>>) =>
    settled(all).length === count;

function messageText(message: UIMessage): string {
  return message.parts
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

async function answerApproval(
  session: ClientSession,
  origin: string,
  signal: AbortSignal,
) {
  const all = await factsWhen(
    origin,
    session.id,
    (each) => each.some((fact) => fact.type === 'interaction.opened'),
    signal,
  );
  const opened = all.find((fact) => fact.type === 'interaction.opened');
  await session.respond([
    { interactionId: String(opened?.data.interactionId), optionId: 'approve' },
  ]);
}

test("a regenerate answers again in the same session: the model reads the history without the superseded exchange, the read shows one answer, and the session's state, sandbox file and remembered approval stay", async (t) => {
  await using sandbox = await sandboxEnv();
  await using prompts = await recordedPrompts();
  await using database = await worldDatabase(t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const env = {
    ...worldEnv(database.connectionString, {}),
    ...sandbox.env,
    TEST_PROMPTS_FILE: prompts.path,
  };
  await using app = await builtApp(
    { overlays: ['sandbox-fixture', 'regenerate-fixture'], prewarm: true, env },
    t.signal,
  );
  await using eve = await startedEve(app.path, env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using _running = running(mirror);
  const marks = await openRegenerateMarks({ pool });
  const chat = { chatId: 'regenerate-chat', userId: 'grace' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName: 'agent',
  });

  await session.send('write:alpha');
  await answerApproval(session, eve.origin, t.signal);
  await factsWhen(eve.origin, session.id, settledTurns(1), t.signal);
  const beforeInspect = (await prompts.read()).length;
  await session.send('inspect');
  await factsWhen(eve.origin, session.id, settledTurns(2), t.signal);
  const superseded = await waitFor(
    async () => {
      const { latest } = await mirror.session(chat);
      assert.equal(latest?.status, 'completed');
      assert.equal((await mirror.read(chat)).turns.length, 2);
      return latest;
    },
    { signal: t.signal },
  );
  const asked = (await prompts.read()).slice(beforeInspect);
  const before = (await mirror.read(chat)).messages.map((message) => [
    message.role,
    messageText(message),
  ]);

  const delivery = await regenerate({
    marks,
    mirror,
    conversation: chat,
    send: (message) => session.send(message),
  });
  const all = await factsWhen(
    eve.origin,
    session.id,
    settledTurns(3),
    t.signal,
  );
  const reasked = (await prompts.read()).slice(beforeInspect + asked.length);

  assert.equal(delivery.sessionId, session.id);
  t.diagnostic(`asked: ${JSON.stringify(asked.map(transcript), null, 1)}`);
  assert.deepEqual(reasked.map(transcript), asked.map(transcript));
  assert.deepEqual(transcript(reasked.at(-1) ?? []).slice(-1), [
    `tool: result inspect ${JSON.stringify({
      type: 'json',
      value: {
        session: session.id,
        state: { writes: 1, last: 'alpha' },
        notes: 'alpha',
      },
    })}`,
  ]);
  assert.deepEqual(
    all.flatMap((fact) =>
      fact.type === 'context.settled' ? [fact.data.outcome] : [],
    ),
    ['completed'],
  );

  const read = await waitFor(
    async () => {
      const { latest } = await mirror.session(chat);
      assert.notEqual(latest?.turnId, superseded.turnId);
      assert.equal(latest?.status, 'completed');
      return mirror.read(chat);
    },
    { signal: t.signal },
  );
  const after = read.messages.map((message) => [
    message.role,
    messageText(message),
  ]);
  assert.deepEqual(after.slice(0, 3), before.slice(0, 3));
  assert.equal(after.length, 4);
  assert.equal(after[3]?.[0], 'assistant');
  assert.notEqual(after[3]?.[1], before[3]?.[1]);
  assert.deepEqual(
    read.turns.map((turn) => turn.status),
    ['completed', 'completed'],
  );

  await marks.mark(session.id, { turnId: superseded.turnId });
  const beforeBeta = (await prompts.read()).length;
  await session.send('write:beta');
  const final = await factsWhen(
    eve.origin,
    session.id,
    (each) =>
      settled(each).length === 4 ||
      each.filter((fact) => fact.type === 'interaction.opened').length > 1,
    t.signal,
  );
  assert.equal(
    final.filter((fact) => fact.type === 'interaction.opened').length,
    1,
  );
  const [beta] = (await prompts.read()).slice(beforeBeta);
  assert.deepEqual(transcript(beta ?? []), [
    ...transcript(reasked.at(-1) ?? []),
    `assistant: ${after[3]?.[1]}`,
    'user: write:beta',
  ]);
});

test('a regenerate is refused, marking nothing, before the first turn and while the latest turn runs', async (t) => {
  await using prompts = await recordedPrompts();
  await using database = await worldDatabase(t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const env = {
    ...worldEnv(database.connectionString, {}),
    TEST_PROMPTS_FILE: prompts.path,
  };
  await using app = await builtApp(
    { overlays: ['regenerate-fixture'], prewarm: false, env },
    t.signal,
  );
  await using eve = await startedEve(app.path, env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  await using _running = running(mirror);
  const marks = await openRegenerateMarks({ pool });
  const chat = { chatId: 'refused-chat', userId: 'heidi' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName: 'agent',
  });
  const regenerating = () =>
    regenerate({
      marks,
      mirror,
      conversation: chat,
      send: (message) => session.send(message),
    });

  await assert.rejects(regenerating(), (error) => {
    assert.ok(error instanceof RegenerateRefusedError);
    assert.deepEqual(error.detail, { reason: 'no-turn' });
    return true;
  });
  await session.send('slow');
  const inFlight = await waitFor(
    async () => {
      const { latest } = await mirror.session(chat);
      assert.equal(latest?.status, 'inProgress');
      return latest;
    },
    { signal: t.signal },
  );
  await assert.rejects(regenerating(), (error) => {
    assert.ok(error instanceof RegenerateRefusedError);
    assert.deepEqual(error.detail, {
      reason: 'in-progress',
      turnId: inFlight.turnId,
    });
    return true;
  });
  assert.equal(await marks.superseded(session.id), undefined);
  await session.cancel();
});
