import { PGlite } from '@electric-sql/pglite';
import { TemporaryFiles } from '@zukhruf/fs';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { tool } from 'ai';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { type TestContext, getTestContext, test } from 'node:test';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  AgentRuntime,
  PgBossTurnQueue,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { SqliteContextStore, SqliteStreamStore } from '@deepagents/context';
import { codex } from '@deepagents/providers/codex';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';
import { SqliteMailboxStore } from '@deepagents/team';

import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { TestLocal } from '../testing/per-test-local.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** A database in memory that stores the context store's tables and search index, applied as a host applies them. */
function installedContext(): DatabaseSync {
  const database = open(':memory:');
  SqliteContextStore.declaration.apply(database, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(database, { rows: 'replace' });
  return database;
}

// The provider reads process.env and globalThis.fetch, which the whole process
// shares; each is replaced once here and reads the fake of the test that calls
// it, a TestLocal, or the real one outside a test (#6864).
const env = new TestLocal<NodeJS.ProcessEnv>();
const fetches = new TestLocal<typeof globalThis.fetch>();
const real = { env: process.env, fetch: globalThis.fetch };
Object.defineProperty(process, 'env', {
  get: () => env.get(getTestContext()) ?? real.env,
  configurable: true,
});
globalThis.fetch = (input, init) =>
  (fetches.get(getTestContext()) ?? real.fetch)(input, init);

function fakeEnv(t: TestContext, fake: NodeJS.ProcessEnv) {
  env.set(t, fake);
}

function fakeFetch(
  t: TestContext,
  implementation: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
) {
  const fetch = t.mock.fn(implementation);
  fetches.set(t, fetch);
  return fetch;
}

/** Responses API `input` items; message items may omit `type`. */
const responsesInput = z.array(z.looseObject({ type: z.string().optional() }));

function accessToken(expiresAt = Date.now() + 3_600_000) {
  return `header.${Buffer.from(JSON.stringify({ exp: expiresAt / 1000 })).toString('base64url')}.signature`;
}

function login(accountId = 'account-a', expiresAt?: number) {
  return {
    auth_mode: 'chatgpt',
    last_refresh: 'original',
    extra: { preserve: true },
    tokens: {
      access_token: accessToken(expiresAt),
      refresh_token: `refresh-${accountId}`,
      id_token: 'original-id-token',
      account_id: accountId,
    },
  };
}

async function localHome(t: TestContext) {
  const directory = await new TemporaryFiles().directory('chatgpt-provider-');
  fakeEnv(t, {
    ...process.env,
    CODEX_HOME: directory.path,
    OPENAI_API_KEY: 'must-not-be-used',
  });
  await writeFile(join(directory.path, 'auth.json'), JSON.stringify(login()));
  return directory;
}

function response(text: string, toolCall = false) {
  const item = toolCall
    ? {
        type: 'function_call',
        id: 'item-call',
        call_id: 'call-1',
        name: 'read_marker',
        arguments: '',
      }
    : { type: 'message', id: 'message-1' };
  const events = [
    {
      type: 'response.created',
      response: {
        id: 'response-1',
        created_at: 1_700_000_000,
        model: 'gpt-5.5',
      },
    },
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', id: 'reasoning-1' },
    },
    {
      type: 'response.reasoning_summary_part.added',
      item_id: 'reasoning-1',
      summary_index: 0,
    },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: 'reasoning-1',
      summary_index: 0,
      delta: 'Checking the marker.',
    },
    {
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'reasoning',
        id: 'reasoning-1',
        encrypted_content: 'encrypted-reasoning',
      },
    },
    { type: 'response.output_item.added', output_index: 1, item },
    ...(toolCall
      ? [
          {
            type: 'response.function_call_arguments.delta',
            item_id: 'item-call',
            output_index: 1,
            delta: '{}',
          },
        ]
      : [
          {
            type: 'response.output_text.delta',
            item_id: 'message-1',
            output_index: 1,
            delta: text,
          },
        ]),
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: {
        ...item,
        ...(toolCall ? { arguments: '{}', status: 'completed' } : {}),
      },
    },
    {
      type: 'response.completed',
      response: {
        usage: {
          input_tokens: 12,
          output_tokens: 4,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens_details: { reasoning_tokens: 1 },
        },
      },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    {
      headers: { 'content-type': 'text/event-stream' },
    },
  );
}

test('Zukhruf executes a host tool and persists history across queued turns', async (t) => {
  await using _home = await localHome(t);
  const requests: Record<string, unknown>[] = [];
  fakeFetch(t, async (_input: unknown, init?: RequestInit) => {
    requests.push(
      z
        .record(z.string(), z.unknown())
        .parse(JSON.parse(z.string().parse(init?.body))),
    );
    return response('blue', requests.length === 1);
  });
  let executions = 0;
  const runtimeSetup = new AgentRuntime(
    defineAgent({
      name: 'ChatGPTTest',
      model: codex('gpt-5.5'),
      instructions: [],
      sandbox: defineSandbox(new VirtualSandboxEnvironment()),
      tools: {
        read_marker: tool({
          inputSchema: z.object({}),
          execute: async () => {
            executions++;
            return 'blue';
          },
        }),
      },
    }),
  );
  const stack = defineStack(async (resources) => {
    const database = resources.use(new PGlite());
    const boss = resources.adopt(
      new PgBoss({ db: fromPglite(database), backend: 'pglite' }),
      (boss) => boss.stop({ graceful: false }),
    );
    boss.on('error', (error) => {
      throw error;
    });
    await boss.start();
    const queue = await PgBossTurnQueue.create(boss, {
      pollingIntervalSeconds: 0.5,
      schema: 'pgboss',
    });
    const streamStore = new SqliteStreamStore(
      resources.use(installed(SqliteStreamStore.declaration)),
    );
    return {
      storage: new ControlledAgentStorage({
        store: new SqliteContextStore(resources.use(installedContext())),
        streams: streamsFor(streamStore),
        queue,
        mailboxStore: new SqliteMailboxStore(
          resources.use(installed(SqliteMailboxStore.declaration)),
        ),
      }),
      clock: globalThis,
    };
  });
  await using runtime = await runtimeSetup.initialize(stack);
  await using worker = await runtime.work();
  const conversation = { chatId: 'provider-test', userId: 'user' };
  const askAndHearBlue = async (text: string) => {
    const turn = await runtime.enqueue(
      conversation,
      userTurn(crypto.randomUUID(), text),
    );
    let answer = '';
    const errors: string[] = [];
    for await (const chunk of turn.stream) {
      if (chunk.type === 'error') errors.push(chunk.errorText);
      if (chunk.type === 'text-delta') answer += chunk.delta;
    }
    assert.deepEqual(errors, []);
    assert.equal(answer, 'blue');
    assert.equal(
      (await runtime.observe(conversation).status(turn.id))?.status,
      'completed',
    );
  };
  await askAndHearBlue('Read the marker.');
  await askAndHearBlue('What was the marker?');
  assert.equal(executions, 1);
  assert.equal(requests.length, 3);
  const history = responsesInput.parse(requests[2].input);
  assert.ok(
    history.some(
      (item) => item.type === 'function_call_output' && item.output === 'blue',
    ),
  );
  assert.ok(
    history.some(
      (item) =>
        item.type === 'reasoning' &&
        item.encrypted_content === 'encrypted-reasoning',
    ),
  );
  assert.equal((await runtime.listHistory('user')).length, 1);
});
