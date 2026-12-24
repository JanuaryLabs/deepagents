import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { WhatsAppGroup } from '@deepagents/demo-zukhruf-whatsapp';
import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

import { participants } from './agent/lib/participants.ts';

const credentials = { username: 'whatsapp', password: 'whatsapp-test' };

/** One model call the scripted model recorded. */
const modelCall = z.object({
  member: z.string(),
  call: z.number(),
  /** How many members' first calls were in flight when this one started. */
  inFlight: z.number(),
  prompt: z.custom<LanguageModelV4Prompt>(),
});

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
      async records() {
        return (await readFile(promptsFile, 'utf8'))
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => modelCall.parse(JSON.parse(line)));
      },
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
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
  const unheard = members.filter((name) => {
    if (name === 'researcher') return false;
    const last = records.filter(({ member }) => member === name).at(-1);
    return !JSON.stringify(last?.prompt).includes(
      'The evidence supports a small pilot first.',
    );
  });
  assert.deepEqual(
    unheard,
    [],
    'the researcher reply is broadcast back to every other member',
  );
});
