import { SqliteDatabase } from '@zukhruf/database/sqlite';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  type AgentDeclaration,
  AgentRuntime,
  defineAgent,
  defineStack,
} from '@deepagents/agent';
import { InMemoryContextStore, StreamStore } from '@deepagents/context';
import { SqliteMailboxStore } from '@deepagents/team';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';
import { ControlledAgentStorage } from '../testing/controlled-agent-storage.fixture.ts';
import { streamsFor } from '../testing/streams-for.fixture.ts';
import { UnusedTurnQueue } from '../testing/unused-turn-queue.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

/** In-memory adapters for runtimes that are initialized but never worked. */
function adapters(resources: AsyncDisposableStack) {
  const streamStoreDatabase = open(':memory:');
  const streamStore = new StreamStore(new SqliteDatabase(streamStoreDatabase));
  resources.defer(() => streamStoreDatabase.close());
  return {
    store: new InMemoryContextStore(),
    streams: streamsFor(streamStore),
    queue: new UnusedTurnQueue(),
    mailboxStore: new SqliteMailboxStore(
      resources.use(installed(SqliteMailboxStore.declaration)),
    ),
  };
}

const model = new MockLanguageModelV4();
const sandbox = buildSandbox();

function declaration(name: string, subagents: AgentDeclaration[] = []) {
  return defineAgent({ name, model, sandbox, instructions: [], subagents });
}

test('AgentRuntime rejects duplicate names anywhere in the declaration graph', async () => {
  const root = declaration('root', [
    declaration('worker'),
    declaration('branch', [declaration('worker')]),
  ]);

  const duplicateNamesSetup = new AgentRuntime(root);
  const duplicateNamesStack = defineStack(async (resources) => ({
    storage: new ControlledAgentStorage(adapters(resources)),
    clock: globalThis,
  }));
  await assert.rejects(
    duplicateNamesSetup.initialize(duplicateNamesStack),
    /duplicate agent declaration name "worker"/,
  );
});

test('AgentRuntime rejects blank declaration names', async () => {
  const root = declaration('root', [declaration('  ')]);

  const blankNameSetup = new AgentRuntime(root);
  const blankNameStack = defineStack(async (resources) => ({
    storage: new ControlledAgentStorage(adapters(resources)),
    clock: globalThis,
  }));
  await assert.rejects(
    blankNameSetup.initialize(blankNameStack),
    /agent declaration name cannot be empty/,
  );
});

test('AgentRuntime rejects declaration names with surrounding whitespace', async () => {
  const root = declaration('root', [declaration(' researcher ')]);

  const paddedNameSetup = new AgentRuntime(root);
  const paddedNameStack = defineStack(async (resources) => ({
    storage: new ControlledAgentStorage(adapters(resources)),
    clock: globalThis,
  }));
  await assert.rejects(
    paddedNameSetup.initialize(paddedNameStack),
    /agent declaration name " researcher " must not contain surrounding whitespace/,
  );
});
