import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import { MockLanguageModelV4 } from 'ai/test';
import spawn, { SubprocessError } from 'nano-spawn';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { PgBoss } from 'pg-boss';

import {
  type AgentDeclaration,
  AgentRuntime,
  PostgresAgentStorage,
  defineStack,
} from '@deepagents/agent';
import {
  PollingChangeSource,
  type StreamPart,
  StreamStore,
} from '@deepagents/context';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { textResult } from '../testing/stream-results.fixture.ts';
import { userTurn } from '../testing/user-turn.fixture.ts';

/** Installs the storage's tables on the pool, as a host does at deploy, then opens it. */
async function openPostgresStorage(
  options: Parameters<typeof PostgresAgentStorage.open>[0],
) {
  await PostgresAgentStorage.install(options);
  return PostgresAgentStorage.open(options);
}

const testPostgres = new Postgres({ environment: process.env });

const fixture = join(import.meta.dirname, 'crash-worker.fixture.ts');

function fastModel(calls: string[]) {
  return new MockLanguageModelV4({
    doStream: async ({ prompt }) => {
      const text =
        prompt
          .flatMap((message) => (message.role === 'user' ? [message] : []))
          .at(-1)
          ?.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('') ?? '';
      calls.push(text);
      return textResult(`reply:${text}`);
    },
  });
}

function declaration(model: AgentDeclaration['model']): AgentDeclaration {
  return {
    name: 'crash-agent',
    model,
    sandbox: buildSandbox(),
    instructions: [],
  };
}

async function waitForStatus(
  streamStore: StreamStore<'postgres'>,
  id: string,
  accept: string[],
  signal: AbortSignal,
) {
  return waitFor(
    async () => {
      const status = await streamStore.getStreamStatus(id);
      const reached = status ?? 'missing';
      assert.ok(
        accept.includes(reached),
        `timed out waiting for ${accept.join('/')} on ${id} (last: ${reached})`,
      );
      return status;
    },
    { signal, interval: 200 },
  );
}

async function collectText(stream: ReadableStream<StreamPart>) {
  let text = '';
  for await (const part of stream) {
    if (part.type === 'text-delta') text += part.delta;
  }
  return text;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('zukhruf crash recovery — worker process killed mid-turn', () => {
  it('stops an owned crash-worker when its parent test process exits', async (t) => {
    await using container = await testPostgres.database();
    await using resources = new AsyncDisposableStack();

    const ownerSource = `
          import { spawn } from 'node:child_process';
          const fixture = spawn(
            process.execPath,
            ${JSON.stringify([fixture, container.connectionString])},
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          console.log('FIXTURE ' + fixture.pid);
          fixture.stdout.pipe(process.stdout);
          fixture.stderr.pipe(process.stderr);
          setInterval(() => {}, 1 << 30);
        `;
    const subprocess = spawn(
      process.execPath,
      ['--input-type=module', '--eval', ownerSource],
      { stdin: 'ignore' },
    );
    const completed = Promise.allSettled([subprocess]);
    const owner = await subprocess.nodeChildProcess;
    resources.defer(async () => {
      owner.kill('SIGKILL');
      await completed;
    });
    assert.ok(owner.stdout);
    using lines = createInterface({
      input: owner.stdout,
      signal: t.signal,
    });
    const output = lines[Symbol.asyncIterator]();
    const first = await output.next();
    assert.ok(!first.done, 'owner exited before reporting the fixture PID');
    const match = first.value.match(/^FIXTURE (\d+)$/);
    assert.ok(match, first.value);
    const fixturePid = Number(match[1]);
    resources.defer(() => {
      if (isProcessAlive(fixturePid)) process.kill(fixturePid, 'SIGKILL');
    });

    let line = await output.next();
    while (!line.done && line.value !== 'WORKER READY') {
      line = await output.next();
    }
    assert.ok(!line.done, 'owner output ended before WORKER READY');
    owner.kill('SIGTERM');
    await assert.rejects(subprocess, {
      name: 'SubprocessError',
      signalName: 'SIGTERM',
    });
    await waitFor(() => assert.equal(isProcessAlive(fixturePid), false), {
      signal: t.signal,
      interval: 100,
    });
  });

  it('heartbeat lapse fails the job; the DLQ reconciler flips the stream and unblocks the chat', async (t) => {
    await using container = await testPostgres.database();

    const pool = container.pool();
    const streamStore = new StreamStore(
      new PostgresDatabase(new NodePostgresQueryable(pool), {
        schema: 'public',
      }),
    );

    const boss = new PgBoss({
      connectionString: container.connectionString,
      monitorIntervalSeconds: 2,
      superviseIntervalSeconds: 2,
    });
    boss.on('error', () => {});
    await boss.start();
    await using storage = await openPostgresStorage({
      pool,
      boss,
      queue: { heartbeatSeconds: 10, pollingIntervalSeconds: 0.5 },
      changeSource: new PollingChangeSource({ reads: streamStore }),
    });
    const { queue } = storage;

    const calls: string[] = [];
    const runtimeSetup = new AgentRuntime(declaration(fastModel(calls)));
    const stack = defineStack(async () => ({ storage, clock: globalThis }));
    const runtime = await runtimeSetup.initialize(stack);
    const conversation = { chatId: 'crash-chat', userId: 'u1' };

    try {
      await using resources = new AsyncDisposableStack();
      const first = await runtime.enqueue(
        conversation,
        userTurn(crypto.randomUUID(), 'a very long task'),
      );

      const subprocess = spawn(
        process.execPath,
        [fixture, container.connectionString],
        { stdin: 'ignore' },
      );
      const completed = Promise.allSettled([subprocess]);
      const child = await subprocess.nodeChildProcess;
      resources.defer(async () => {
        child.kill('SIGKILL');
        await completed;
      });

      try {
        await waitForStatus(streamStore, first.id, ['running'], t.signal);
      } catch (error) {
        child.kill('SIGKILL');
        const ended = await subprocess.catch((failure: unknown) => failure);
        const stderr =
          ended instanceof SubprocessError ? ended.stderr : inspect(ended);
        throw new Error(
          `${Error.isError(error) ? error.message : String(error)}\nchild stderr:\n${stderr}`,
          { cause: error },
        );
      }

      child.kill('SIGKILL');
      await assert.rejects(subprocess, {
        name: 'SubprocessError',
        signalName: 'SIGKILL',
      });

      await using worker = await runtime.work();
      await waitForStatus(streamStore, first.id, ['failed'], t.signal);
      const failed = await streamStore.getStream(first.id);
      assert.notEqual(
        failed?.error ?? '',
        '',
        'orphaned stream carries an error message',
      );

      const second = await runtime.enqueue(
        conversation,
        userTurn(crypto.randomUUID(), 'after the crash'),
      );
      const text = await collectText(second.stream);
      assert.equal(text, 'reply:after the crash', 'chat unblocked');
      assert.deepStrictEqual(
        calls,
        ['after the crash'],
        'crashed turn never re-ran',
      );
      assert.equal(await streamStore.getStreamStatus(first.id), 'failed');

      // pg-boss deletes the successor's job after its handler returns, which is after its stream completes.
      await waitFor(
        async () =>
          assert.deepStrictEqual(
            (await boss.findJobs(queue.queue, { key: 'crash-chat' })).map(
              (j) => j.state,
            ),
            [],
            'DLQ reconciler deleted the crashed source job and the successor was GC-ed on commit — no orphan job accumulates in the main queue',
          ),
        { signal: t.signal },
      );
    } finally {
      await boss.stop({ graceful: false });
    }
  });
});
