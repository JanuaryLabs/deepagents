/**
 * Worker fixture for the crash-recovery test: connects to the Postgres given
 * in argv[2], starts consuming turns with a deliberately slow model, and
 * never exits on its own — the parent test SIGKILLs it mid-turn.
 */
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { parseArgs } from 'node:util';
import pg from 'pg';
import { PgBoss } from 'pg-boss';

import {
  type AgentDeclaration,
  AgentRuntime,
  PostgresAgentStorage,
  defineStack,
} from '@deepagents/agent';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { usage } from '../testing/usage.fixture.ts';

const {
  positionals: [connectionString],
} = parseArgs({ allowPositionals: true });
if (!connectionString)
  throw new Error('usage: crash-worker.fixture.ts <connection-string>');

const glacialModel = new MockLanguageModelV4({
  doStream: {
    stream: simulateReadableStream({
      initialDelayInMs: 100,
      chunkDelayInMs: 500,
      chunks: [
        { type: 'text-start', id: 't1' },
        ...Array.from({ length: 200 }, (_, i) => ({
          type: 'text-delta' as const,
          id: 't1',
          delta: `chunk-${i} `,
        })),
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: { unified: 'stop', raw: '' }, usage },
      ],
    }),
  },
});

const declaration: AgentDeclaration = {
  name: 'crash-agent',
  model: glacialModel,
  sandbox: buildSandbox(),
  instructions: [],
};

const boss = new PgBoss(connectionString);
boss.on('error', () => {});
await boss.start();
// Never ended: the pool ends with this process, which the parent kills.
const pool = new pg.Pool({ connectionString });
const storage = new PostgresAgentStorage({
  database: new PostgresDatabase(new NodePostgresQueryable(pool), {
    schema: 'public',
  }),
  pool,
  boss,
  queue: { heartbeatSeconds: 10, pollingIntervalSeconds: 0.5 },
});

const runtime = new AgentRuntime(declaration);
const stack = defineStack(async () => ({ storage, clock: globalThis }));
const host = await runtime.initialize(stack);
await host.work();
console.log('WORKER READY');

const ownerPid = process.ppid;
setInterval(() => {
  if (process.ppid !== ownerPid) process.exit(0);
}, 100);
