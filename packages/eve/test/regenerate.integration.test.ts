import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { type UIMessage, isTextUIPart } from 'ai';
import type { ClientSession } from 'eve/client';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';
import {
  RegenerateRefusedError,
  regenerate,
  regenerateMarks,
} from '@deepagents/eve/regenerate';

import { facts, fixture, settled, worldEnv } from './eve-app.ts';
import { eveClient, mirrorPool, openMirror } from './mirror-host.ts';

const testbed = new DockerTestbed({ environment: process.env });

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
  await using app = await buildEveApp(
    fixture('sandbox-fixture', 'regenerate-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: false, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const marks = regenerateMarks({ pool });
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
      // session() and read() are two snapshots: a read can already hold the
      // second turn, still running, while latest is the first one.
      const { turns } = await mirror.read(chat);
      assert.deepEqual(
        turns.map((turn) => turn.status),
        ['completed', 'completed'],
      );
      assert.equal(latest?.agentTurnId, turns.at(-1)?.turnId);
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
  await using app = await buildEveApp(
    fixture('regenerate-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const marks = regenerateMarks({ pool });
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

test("a regenerate whose compaction fails hides nothing: the read keeps the superseded exchange beside the failed turn, and the next message's compaction drops it from the model's history and the read alike", async (t) => {
  await using prompts = await recordedPrompts();
  await using database = await worldDatabase(t.signal);
  await using pool = await mirrorPool(database.connectionString);
  const env = {
    ...worldEnv(database.connectionString, {}),
    TEST_PROMPTS_FILE: prompts.path,
  };
  await using app = await buildEveApp(
    fixture('regenerate-fixture', 'mirror-leader-fixture'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);
  const client = eveClient(eve.origin);
  await using mirror = await openMirror(pool, client);
  const marks = regenerateMarks({ pool });
  const chat = { chatId: 'failed-compaction-chat', userId: 'ivan' };
  const { session } = await client.sessions.create();
  await mirror.register({
    sessionId: session.id,
    conversation: chat,
    agentName: 'agent',
  });
  const readWhen = (turns: readonly string[]) =>
    waitFor(
      async () => {
        const read = await mirror.read(chat);
        assert.deepEqual(
          read.turns.map((turn) => turn.status),
          turns,
        );
        return read.messages.map((message) => [
          message.role,
          messageText(message),
        ]);
      },
      { signal: t.signal },
    );

  await session.send('compaction breaks');
  await factsWhen(eve.origin, session.id, settledTurns(1), t.signal);
  const exchange = await readWhen(['completed']);

  await regenerate({
    marks,
    mirror,
    conversation: chat,
    send: (message) => session.send(message),
  });
  const failed = await factsWhen(
    eve.origin,
    session.id,
    settledTurns(2),
    t.signal,
  );
  // A strategy that throws fails the model call and the turn; eve records
  // no compaction for it.
  assert.deepEqual(
    failed.flatMap((fact) =>
      fact.type === 'context.settled' || fact.type === 'turn.settled'
        ? [[fact.type, fact.data.outcome]]
        : [],
    ),
    [
      ['turn.settled', 'completed'],
      ['turn.settled', 'failed'],
    ],
  );
  assert.deepEqual(await readWhen(['completed', 'failed']), [
    ...exchange,
    ['user', 'compaction breaks'],
  ]);

  const beforeNext = (await prompts.read()).length;
  await session.send('hello');
  const all = await factsWhen(
    eve.origin,
    session.id,
    settledTurns(3),
    t.signal,
  );
  assert.deepEqual(
    all.flatMap((fact) =>
      fact.type === 'context.settled' ? [fact.data.outcome] : [],
    ),
    ['completed'],
  );
  const [next] = (await prompts.read()).slice(beforeNext);
  const read = await readWhen(['failed', 'completed']);
  assert.deepEqual(transcript(next ?? []), [
    'user: compaction breaks',
    'user: hello',
  ]);
  assert.deepEqual(read.slice(0, 2), [
    ['user', 'compaction breaks'],
    ['user', 'hello'],
  ]);
  assert.equal(read.length, 3);
});
