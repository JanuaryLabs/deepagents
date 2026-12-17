import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError, ProcessEndedError } from '@zukhruf/process';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { WhatsAppGroup } from '@deepagents/demo-zukhruf-whatsapp';

import { participants } from './agent/lib/participants.ts';

/*
 * How this test boots the app on a real eve server: a world-postgres
 * database, the app built by `eve build` in a temporary directory with the
 * scripted model copied over `agent/agent.ts`, and one `eve start` process.
 * Copied from packages/eve/test/eve-app.ts (strike 2): `node`, `succeed`,
 * `worldDatabase`, `builtApp` and `freePort` as they are there; `startedEve`
 * (its start again on EADDRINUSE, #8977) with `eveStart` inlined and without
 * the origin it adds. Changed: the app is this demo's `agent/`,
 * `world/` and package.json, overlaid with `scripted/`; the world reads
 * `DATABASE_URL`. Mirror a fix in both.
 */

const repoModules = resolve(import.meta.dirname, '../../node_modules');
const eveBin = join(repoModules, 'eve/bin/eve.js');
const bootstrapBin = join(repoModules, '@workflow/world-postgres/bin/setup.js');
const credentials = { username: 'whatsapp', password: 'whatsapp-test' };

function node(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return new Command(process.execPath, args, { env, clock: globalThis, cwd });
}

async function succeed(name: string, command: Command, signal: AbortSignal) {
  const run = await command.run({ signal });
  if (run.exitCode !== 0) throw new ExitError(name, run);
}

async function worldDatabase(signal: AbortSignal) {
  const database = await new Postgres({ environment: process.env }).database({
    signal,
  });
  await succeed(
    'bootstrap',
    node([bootstrapBin], {
      ...process.env,
      WORKFLOW_POSTGRES_URL: database.connectionString,
    }),
    signal,
  );
  return database;
}

async function builtApp(env: NodeJS.ProcessEnv, signal: AbortSignal) {
  const directory = await new TemporaryFiles().directory('whatsapp-app-');
  for (const part of ['agent', 'world', 'package.json']) {
    await cp(join(import.meta.dirname, part), join(directory.path, part), {
      recursive: true,
    });
  }
  await cp(join(import.meta.dirname, 'scripted'), directory.path, {
    recursive: true,
  });
  await symlink(repoModules, join(directory.path, 'node_modules'));
  await succeed(
    'eve build',
    node([eveBin, 'build', '--skip-sandbox-prewarm'], env, directory.path),
    signal,
  );
  return directory;
}

async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

/**
 * One `eve start` process, ready once it listens. eve's server binds the port
 * it is given only once it has booted, and `eve start --port 0` picks the port
 * the same way, so another process can take it first (#8977): a start that
 * fails with EADDRINUSE starts again on a fresh port, until the signal aborts.
 */
async function startedEve(
  app: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
) {
  for (;;) {
    const port = await freePort();
    try {
      const started = await node(
        [eveBin, 'start', '--host', '127.0.0.1', '--port', String(port)],
        { ...env, PORT: String(port) },
        app,
      ).start({ ready: { line: /Listening on/ }, signal });
      return Object.assign(started, { port });
    } catch (error) {
      if (
        !(error instanceof ProcessEndedError) ||
        !error.stderr.includes('listen EADDRINUSE')
      ) {
        throw error;
      }
    }
  }
}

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
    const app = resources.use(await builtApp(env, signal));
    const { port } = resources.use(await startedEve(app.path, env, signal));
    const moved = resources.move();
    return {
      baseUrl: `http://127.0.0.1:${port}`,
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
