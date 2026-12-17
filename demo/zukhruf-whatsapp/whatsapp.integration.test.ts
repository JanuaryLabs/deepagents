import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { WhatsAppGroup } from '@deepagents/demo-zukhruf-whatsapp';
import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

import { participants } from './agent/lib/participants.ts';

const credentials = { username: 'whatsapp', password: 'whatsapp-test' };

/** The app served by one `eve start`, with the records its scripted model appends. */
async function servedApp(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const records = resources.use(
      await new TemporaryFiles().directory('whatsapp-prompts-'),
    );
    const promptsFile = join(records.path, 'prompts.jsonl');
    await writeFile(promptsFile, '');
    const database = resources.use(await worldDatabase(signal));
    const env = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'whatsapp-test-1',
      WHATSAPP_PASSWORD: credentials.password,
      TEST_PROMPTS_FILE: promptsFile,
      TEST_GROUP_SIZE: String(participants.size),
    };
    const app = resources.use(
      await buildEveApp(
        {
          root: import.meta.dirname,
          overlays: [join(import.meta.dirname, 'scripted')],
        },
        { env, skipSandboxPrewarm: true, signal },
      ),
    );
    const { origin } = resources.use(await app.serve(env, signal));
    const moved = resources.move();
    return {
      baseUrl: origin,
      async records(): Promise<ModelCall[]> {
        return (await readFile(promptsFile, 'utf8'))
          .split('\n')
          .filter((line) => line !== '')
          .map((line): ModelCall => JSON.parse(line));
      },
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

/** One model call the scripted model recorded. */
interface ModelCall {
  member: string;
  call: number;
  /** How many members' first calls were in flight when this one started. */
  inFlight: number;
  prompt: LanguageModelV4Prompt;
}

test('reserves the human author name from participants', async () => {
  await assert.rejects(
    WhatsAppGroup.create({
      baseUrl: 'http://127.0.0.1:1',
      credentials,
      participants: ['user'],
    }),
    /participant name "user" is reserved for the human author/,
  );
});

test('every member sees a group message concurrently and only volunteers publish replies', async (t) => {
  await using app = await servedApp(t.signal);
  const members = [...participants.keys()];
  await using group = await WhatsAppGroup.create({
    baseUrl: app.baseUrl,
    credentials,
    participants: members,
  });

  const messages = await group.send(
    'Should we launch the proposed product immediately?',
  );

  const records = await app.records();
  assert.equal(
    Math.max(
      ...records
        .filter(({ call }) => call === 1)
        .map(({ inFlight }) => inFlight),
    ),
    members.length,
  );
  assert.deepEqual(
    messages.map(({ author, content }) => ({ author, content })),
    [
      {
        author: 'user',
        content: 'Should we launch the proposed product immediately?',
      },
      {
        author: 'researcher',
        content: 'The evidence supports a small pilot first.',
      },
    ],
  );
  for (const name of members) {
    if (name === 'researcher') continue;
    const last = records.filter(({ member }) => member === name).at(-1);
    assert.equal(
      JSON.stringify(last?.prompt).includes(
        'The evidence supports a small pilot first.',
      ),
      true,
      `the researcher reply is broadcast back to ${name}`,
    );
  }
});
