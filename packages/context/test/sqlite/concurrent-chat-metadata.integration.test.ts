import { open } from '@zukhruf/sqlite-open';
import { Sqlite } from '@zukhruf/testing/sqlite';
import type { LanguageModelUsage } from 'ai';
import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { z } from 'zod';

import {
  ChatNotFoundError,
  ContextEngine,
  InMemoryContextStore,
  SqliteContextStore,
  assistantText,
  user,
} from '@deepagents/context';

/** Applies the context store's declarations, as a host does before it opens the store. */
function withContextTables(db: DatabaseSync): DatabaseSync {
  SqliteContextStore.declaration.apply(db, { rows: 'keep' });
  SqliteContextStore.searchDeclaration.apply(db, { rows: 'replace' });
  return db;
}

const sqlite = new Sqlite();

// trackUsage merges token counts into the chat metadata as a LanguageModelUsage.
const storedUsageSchema = z
  .object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional(),
    totalTokens: z.number().optional(),
  })
  .optional();

function usage(input: number, output: number): LanguageModelUsage {
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: input + output,
    inputTokenDetails: {
      noCacheTokens: undefined,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    },
    outputTokenDetails: {
      textTokens: undefined,
      reasoningTokens: undefined,
    },
  };
}

test('concurrent trackUsage calls accumulate both usages without losing one', async () => {
  const store = new InMemoryContextStore();
  const engine = new ContextEngine({
    store,
    chatId: 'usage-race',
    userId: 'user-1',
  });
  engine.set(user('turn 1'), assistantText('reply'));
  await engine.save();

  await Promise.all([
    engine.trackUsage(usage(100, 10)),
    engine.trackUsage(usage(200, 20)),
  ]);

  const chat = await store.getChat('usage-race');
  const stored = storedUsageSchema.parse(chat?.metadata?.usage);
  assert.equal(
    stored?.totalTokens,
    330,
    'both concurrent trackUsage calls must survive',
  );
  assert.equal(stored?.inputTokens, 300);
  assert.equal(stored?.outputTokens, 30);
});

test('trackUsage keeps a usage detail undefined when no call reported it', async () => {
  const store = new InMemoryContextStore();
  const engine = new ContextEngine({
    store,
    chatId: 'usage-details',
    userId: 'user-1',
  });
  engine.set(user('turn 1'), assistantText('reply'));
  await engine.save();

  await engine.trackUsage(usage(100, 10));
  await engine.trackUsage(usage(200, 20));

  const chat = await store.getChat('usage-details');
  const stored = z
    .object({
      inputTokens: z.number(),
      inputTokenDetails: z.object({
        cacheReadTokens: z.number().optional(),
      }),
      outputTokenDetails: z.object({
        reasoningTokens: z.number().optional(),
      }),
    })
    .parse(chat?.metadata?.usage);
  assert.equal(stored.inputTokens, 300);
  assert.equal(stored.inputTokenDetails.cacheReadTokens, undefined);
  assert.equal(stored.outputTokenDetails.reasoningTokens, undefined);
});

test('independent stores merging different metadata keys both survive', async () => {
  await using database = await sqlite.database();
  const first = new SqliteContextStore(withContextTables(database.connection));
  using secondConnection = open(database.path);
  const second = new SqliteContextStore(withContextTables(secondConnection));
  await first.createChat({ id: 'meta-chat', userId: 'user-1' });
  await Promise.all([
    first.updateChat('meta-chat', (chat) => ({
      metadata: { ...chat.metadata, alpha: 'from-first' },
    })),
    second.updateChat('meta-chat', (chat) => ({
      metadata: { ...chat.metadata, beta: 'from-second' },
    })),
  ]);

  const chat = await first.getChat('meta-chat');
  assert.deepEqual(chat?.metadata, {
    alpha: 'from-first',
    beta: 'from-second',
  });
});

test('an updater returning undefined aborts without writing', async () => {
  await using database = await sqlite.database();
  const first = new SqliteContextStore(withContextTables(database.connection));
  await first.createChat({ id: 'meta-chat', userId: 'user-1' });
  await first.updateChat('meta-chat', (chat) => ({
    metadata: { ...chat.metadata, keep: 'me' },
  }));

  const untouched = await first.updateChat('meta-chat', () => undefined);

  assert.deepEqual(untouched.metadata, { keep: 'me' });
  assert.deepEqual((await first.getChat('meta-chat'))?.metadata, {
    keep: 'me',
  });
});

test('updating metadata of a missing chat throws', async () => {
  await using database = await sqlite.database();
  const first = new SqliteContextStore(withContextTables(database.connection));
  await first.createChat({ id: 'meta-chat', userId: 'user-1' });
  await assert.rejects(
    first.updateChat('no-such-chat', (chat) => ({
      metadata: chat.metadata,
    })),
    (error) =>
      error instanceof ChatNotFoundError && error.chatId === 'no-such-chat',
  );
});
