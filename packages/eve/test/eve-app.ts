import { TemporaryFiles } from '@zukhruf/fs';
import {
  Command,
  ExitError,
  type Process,
  ProcessEndedError,
} from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

/**
 * How the eve tests boot a real eve app on the Postgres world: a bootstrapped
 * database, the fixture built by `eve build` in a temporary directory, and
 * `eve start` processes that each test disposes.
 */

const postgres = new Postgres({ environment: process.env });
export const repoModules = resolve(
  import.meta.dirname,
  '../../../node_modules',
);
const eveBin = join(repoModules, 'eve/bin/eve.js');
const bootstrapBin = join(repoModules, '@workflow/world-postgres/bin/setup.js');
const password = 'eve-test';
export const credentials = { username: 'test', password };
export const auth = `Basic ${Buffer.from(`test:${password}`).toString('base64')}`;
export const poolMax = 6;

export function node(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return new Command(process.execPath, args, { env, clock: globalThis, cwd });
}

export async function succeed(
  name: string,
  command: Command,
  signal: AbortSignal,
) {
  const run = await command.run({ signal });
  if (run.exitCode !== 0) throw new ExitError(name, run);
}

/** A database with world-postgres's schema, as its `bootstrap` CLI makes it. */
export async function worldDatabase(signal: AbortSignal) {
  const database = await postgres.database({ signal });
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

export interface AppOptions {
  /** Folders under test/ copied over `fixture/` in order, each overriding the files it holds. */
  readonly overlays: readonly string[];
  /** Runs the sandbox provider's `prepare`, which `--skip-sandbox-prewarm` skips. */
  readonly prewarm: boolean;
  readonly env: NodeJS.ProcessEnv;
}

/** The fixture app built by `eve build`, in a temporary directory so `.eve/` stays out of the repo. */
export async function builtApp(options: AppOptions, signal: AbortSignal) {
  const directory = await new TemporaryFiles().directory('eve-app-');
  for (const fixture of ['fixture', ...options.overlays]) {
    await cp(join(import.meta.dirname, fixture), directory.path, {
      recursive: true,
    });
  }
  await symlink(repoModules, join(directory.path, 'node_modules'));
  await succeed(
    'eve build',
    node(
      [eveBin, 'build', ...(options.prewarm ? [] : ['--skip-sandbox-prewarm'])],
      options.env,
      directory.path,
    ),
    signal,
  );
  return directory;
}

export async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  assert.ok(address !== null && typeof address === 'object');
  return address.port;
}

/** The environment the fixture's world module and channel read. */
export function worldEnv(
  connectionString: string,
  overrides: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TEST_WORLD_URL: connectionString,
    TEST_WORLD_POOL_MAX: String(poolMax),
    TEST_WORLD_QUEUE_CONCURRENCY: String(poolMax - 2),
    TEST_WORLD_DEPLOYMENT_ID: 'eve-test-1',
    TEST_EVE_PASSWORD: password,
    ...overrides,
  };
}

export function eveStart(app: string, port: number, env: NodeJS.ProcessEnv) {
  return node(
    [eveBin, 'start', '--host', '127.0.0.1', '--port', String(port)],
    { ...env, PORT: String(port) },
    app,
  );
}

/**
 * One `eve start` process, ready once it listens; disposal stops its process
 * group. eve's server binds the port it is given only once it has booted, and
 * `eve start --port 0` picks the port the same way, so another process can take
 * it first (#8977): a start that fails with EADDRINUSE starts again on a fresh
 * port, until the signal aborts.
 */
export async function startedEve(
  app: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<Process<'pipe', 'pipe', 'pipe'> & { origin: string; port: number }> {
  for (;;) {
    const port = await freePort();
    try {
      const started = await eveStart(app, port, env).start({
        ready: { line: /Listening on/ },
        signal,
      });
      return Object.assign(started, {
        origin: `http://127.0.0.1:${port}`,
        port,
      });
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

export async function send(origin: string, path: string, message: string) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const body: unknown = await response.json();
  assert.ok(
    typeof body === 'object' &&
      body !== null &&
      'sessionId' in body &&
      typeof body.sessionId === 'string',
  );
  return { sessionId: body.sessionId };
}

export interface Fact {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

/** The facts of a session's stream, in order: each line holds `{ at, facts }` or a progress record. */
export async function facts(
  origin: string,
  sessionId: string,
): Promise<Fact[]> {
  const response = await fetch(
    `${origin}/eve/v1/session/${sessionId}/stream?startIndex=0&follow=false`,
    { headers: { authorization: auth } },
  );
  assert.equal(response.status, 200);
  return (await response.text())
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => {
      const parsed: { facts?: Fact[] } = JSON.parse(line);
      return parsed.facts ?? [];
    });
}

export const settled = (all: Fact[]) =>
  all.filter((fact) => fact.type === 'turn.settled');

/** The replies of the session's settled turns, once it has `turns` of them. */
export async function replies(
  origin: string,
  sessionId: string,
  turns: number,
  signal: AbortSignal,
): Promise<unknown[]> {
  const all = await waitFor(
    async () => {
      const read = await facts(origin, sessionId);
      assert.equal(settled(read).length, turns);
      return read;
    },
    { signal },
  );
  return all
    .filter((fact) => fact.type === 'content.completed')
    .map((fact) => fact.data.value);
}
