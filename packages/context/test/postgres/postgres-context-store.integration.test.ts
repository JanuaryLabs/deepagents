import { untilAborted } from '@zukhruf/async';
import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { waitFor } from '@zukhruf/testing/async';
import { Postgres } from '@zukhruf/testing/postgres';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import pg from 'pg';

import { ContextStore } from '@deepagents/context';

const testPostgres = new Postgres({ environment: process.env });

/**
 * Integration tests for PostgreSQL ContextStore.
 *
 * These tests require Docker to be installed and running.
 * Tests fail explicitly if Docker is not available.
 */
describe('PostgreSQL ContextStore Integration', () => {
  describe('Transactions', () => {
    it('rejects with the error that ended the transaction when its connection dies, not with the failed rollback', async (t) => {
      await using container = await testPostgres.database();
      const pool = container.pool({ application_name: 'store-under-test' });
      const blocker = new pg.Client({
        connectionString: container.connectionString,
      });
      await blocker.connect();
      try {
        const store = new ContextStore(
          new PostgresDatabase(new NodePostgresQueryable(pool), {
            schema: 'public',
          }),
        );
        await store.createChat({ id: 'chat-tx', userId: 'user-1' });
        await blocker.query('BEGIN');
        await blocker.query(
          'SELECT 1 FROM "public"."chats" WHERE id = $1 FOR UPDATE',
          ['chat-tx'],
        );

        const update = store.updateChat('chat-tx', () => ({
          title: 'renamed',
        }));
        const waiting = await waitFor(
          async () => {
            const { rows } = await blocker.query<{ pid: number }>(
              `SELECT pid FROM pg_stat_activity
                WHERE datname = current_database()
                  AND application_name = 'store-under-test'
                  AND wait_event_type = 'Lock'`,
            );
            assert.strictEqual(rows.length, 1);
            return rows[0].pid;
          },
          { signal: t.signal },
        );
        // The update can reject before the blocker hears that the kill was sent.
        await Promise.all([
          assert.rejects(update, { name: 'PostgresError', sqlState: '57P01' }),
          blocker.query('SELECT pg_terminate_backend($1)', [waiting]),
        ]);
      } finally {
        await blocker.end();
      }
    });
  });

  describe('Opening', () => {
    it('opens an existing schema while other stores open it at the same time', async () => {
      await using container = await testPostgres.database();
      const schema = `open_${randomUUID().replaceAll('-', '_')}`;
      await new ContextStore(
        new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
          schema,
        }),
      ).provision();

      // Each store has a database of its own, as every host process does, so
      // six at once make the overlap of their provisions dependable.
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, async () => {
          const store = new ContextStore(
            new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
              schema,
            }),
          );
          await store.provision();
          return store;
        }),
      );
      const stores = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result): unknown =>
          result.status === 'fulfilled' ? 'opened' : result.reason,
        ),
        Array.from({ length: 6 }, () => 'opened'),
      );
      await stores[0].createChat({ id: 'chat-open', userId: 'user-1' });
      assert.strictEqual(
        (await stores[5].getChat('chat-open'))?.id,
        'chat-open',
      );
    });

    it('keeps the rows of a schema that keeps message data as jsonb, and the foreign keys to its messages, when the store provisions', async () => {
      await using container = await testPostgres.database();
      const pool = container.pool();
      await pool.query(
        await readFile(
          join(
            import.meta.dirname,
            '../../src/testing/jsonb-messages-7.109.0.fixture.sql',
          ),
          'utf8',
        ),
      );

      const after = new ContextStore(
        new PostgresDatabase(new NodePostgresQueryable(pool), {
          schema: 'zukhruf',
        }),
      );

      assert.deepStrictEqual((await after.getMessage('msg-jsonb'))?.data, {
        text: 'kept',
      });
      const { rows } = await pool.query<{ data_type: string }>(
        `SELECT data_type FROM information_schema.columns
          WHERE table_schema = 'zukhruf' AND table_name = 'messages'
            AND column_name = 'data'`,
      );
      assert.deepStrictEqual(rows, [{ data_type: 'json' }]);
      assert.deepStrictEqual(
        {
          branchHead: (await after.getActiveBranch('chat-jsonb'))
            ?.headMessageId,
          checkpoint: (await after.getCheckpoint('chat-jsonb', 'start'))
            ?.messageId,
          found: (await after.searchMessages('chat-jsonb', 'kept')).map(
            (hit) => hit.message.id,
          ),
        },
        {
          branchHead: 'msg-jsonb',
          checkpoint: 'msg-jsonb',
          found: ['msg-jsonb'],
        },
      );
      const { rows: referring } = await pool.query<{ table: string }>(
        `SELECT conrelid::regclass::text AS table FROM pg_constraint
          WHERE contype = 'f' AND confrelid = 'zukhruf.messages'::regclass
          ORDER BY 1`,
      );
      assert.deepStrictEqual(
        referring.map(({ table }) => table),
        [
          'zukhruf.branches',
          'zukhruf.checkpoints',
          'zukhruf.messages',
          'zukhruf.messages_fts',
        ],
      );
    });

    it('creates a new schema while other stores create it at the same time', async () => {
      await using container = await testPostgres.database();
      const schema = `open_${randomUUID().replaceAll('-', '_')}`;

      const results = await Promise.allSettled(
        Array.from({ length: 3 }, async () => {
          const store = new ContextStore(
            new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
              schema,
            }),
          );
          await store.provision();
          return store;
        }),
      );
      const stores = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result): unknown =>
          result.status === 'fulfilled' ? 'opened' : result.reason,
        ),
        ['opened', 'opened', 'opened'],
      );
      await stores[0].createChat({ id: 'chat-new', userId: 'user-1' });
      assert.strictEqual((await stores[2].getChat('chat-new'))?.id, 'chat-new');
    });
  });

  // ==========================================================================
  // Message Operations
  // ==========================================================================

  describe('Message Operations', () => {
    it('serializes concurrent chat updaters from independent stores', async () => {
      await using container = await testPostgres.database();

      const first = new ContextStore(
        new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
          schema: 'public',
        }),
      );
      const second = new ContextStore(
        new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
          schema: 'public',
        }),
      );
      await first.createChat({ id: 'chat-cas', userId: 'user-1' });
      // Else `second` makes its tables inside the race and reads after the
      // update of `first` has committed.
      await second.provision();
      await Promise.all([
        first.updateChat('chat-cas', (chat) => ({
          metadata: { ...chat.metadata, firstKey: 'first' },
        })),
        second.updateChat('chat-cas', (chat) => ({
          metadata: { ...chat.metadata, secondKey: 'second' },
        })),
      ]);
      assert.deepStrictEqual((await first.getChat('chat-cas'))?.metadata, {
        firstKey: 'first',
        secondKey: 'second',
      });
    });
  });

  describe('Signal', () => {
    it('ends a verb that waits for a lock, and the server keeps no statement of it', async (t) => {
      await using container = await testPostgres.database();
      const store = new ContextStore(
        new PostgresDatabase(
          new NodePostgresQueryable(
            container.pool({ application_name: 'store-under-test' }),
          ),
          { schema: 'public' },
        ),
      );
      await store.createChat({ id: 'chat-1', userId: 'user-1' });
      const blocker = new pg.Client({
        connectionString: container.connectionString,
      });
      await blocker.connect();
      // Not the blocker: pg_stat_activity stays the same inside a transaction.
      const monitor = container.pool();
      const connections = async (condition: string) => {
        const { rows } = await monitor.query(
          `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database()
              AND application_name = 'store-under-test'
              AND ${condition}`,
        );
        return rows.length;
      };
      const waiting = () => connections(`wait_event_type = 'Lock'`);
      const busy = () => connections(`state <> 'idle'`);
      try {
        await blocker.query('BEGIN');
        await blocker.query(
          `SELECT 1 FROM chats WHERE id = 'chat-1' FOR UPDATE`,
        );
        const controller = new AbortController();
        const update = store.updateChat('chat-1', () => ({ title: 'late' }), {
          signal: controller.signal,
        });
        await waitFor(async () => assert.strictEqual(await waiting(), 1), {
          signal: t.signal,
        });
        const reason = new Error('the caller went away');
        controller.abort(reason);

        await assert.rejects(untilAborted(update, t.signal), reason);
        await waitFor(async () => assert.strictEqual(await busy(), 0), {
          signal: t.signal,
        });
      } finally {
        await blocker.end();
      }
      assert.strictEqual((await store.getChat('chat-1'))?.title, undefined);
    });
  });

  // ==========================================================================
  // PostgreSQL-Specific Tests
  // ==========================================================================

  describe('PostgreSQL-Specific', () => {
    describe('JSONB Metadata', () => {
      it('should filter by string metadata value', async () => {
        await using container = await testPostgres.database();

        const store = new ContextStore(
          new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
            schema: 'public',
          }),
        );
        await store.createChat({
          id: 'chat-meta-string',
          userId: 'user-meta-test',
          metadata: { category: 'support' },
        });

        await store.createChat({
          id: 'chat-meta-string-2',
          userId: 'user-meta-test',
          metadata: { category: 'sales' },
        });

        const results = await store.listChats({
          userId: 'user-meta-test',
          metadata: { key: 'category', value: 'support' },
        });

        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].id, 'chat-meta-string');
      });

      it('should filter by boolean metadata value', async () => {
        await using container = await testPostgres.database();

        const store = new ContextStore(
          new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
            schema: 'public',
          }),
        );
        await store.createChat({
          id: 'chat-meta-bool-true',
          userId: 'user-bool-test',
          metadata: { active: true },
        });

        await store.createChat({
          id: 'chat-meta-bool-false',
          userId: 'user-bool-test',
          metadata: { active: false },
        });

        const activeChats = await store.listChats({
          userId: 'user-bool-test',
          metadata: { key: 'active', value: true },
        });

        assert.strictEqual(activeChats.length, 1);
        assert.strictEqual(activeChats[0].id, 'chat-meta-bool-true');

        const inactiveChats = await store.listChats({
          userId: 'user-bool-test',
          metadata: { key: 'active', value: false },
        });

        assert.strictEqual(inactiveChats.length, 1);
        assert.strictEqual(inactiveChats[0].id, 'chat-meta-bool-false');
      });

      it('should filter by number metadata value', async () => {
        await using container = await testPostgres.database();

        const store = new ContextStore(
          new PostgresDatabase(new NodePostgresQueryable(container.pool()), {
            schema: 'public',
          }),
        );
        await store.createChat({
          id: 'chat-meta-num-1',
          userId: 'user-num-test',
          metadata: { priority: 1 },
        });

        await store.createChat({
          id: 'chat-meta-num-2',
          userId: 'user-num-test',
          metadata: { priority: 2 },
        });

        const results = await store.listChats({
          userId: 'user-num-test',
          metadata: { key: 'priority', value: 1 },
        });

        assert.strictEqual(results.length, 1);
        assert.strictEqual(results[0].id, 'chat-meta-num-1');
      });
    });
  });
});
