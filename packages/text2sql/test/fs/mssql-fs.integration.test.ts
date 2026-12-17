import { untilAborted } from '@zukhruf/async';
import { SchemaDriftError } from '@zukhruf/schema-drift';
import { SqlServerDataSource } from '@zukhruf/sql/sqlserver';
import { SqlServer } from '@zukhruf/testing/sqlserver';
import * as assert from 'node:assert';
import { describe, it } from 'node:test';

import { MssqlFs } from '@deepagents/text2sql/sqlserver';

const testSqlServer = new SqlServer({ environment: process.env });

async function install(
  dataSource: SqlServerDataSource,
  schema = 'dbo',
): Promise<void> {
  await MssqlFs.declaration(schema).apply(dataSource, { rows: 'keep' });
}

describe('MssqlFs', () => {
  describe('opening', () => {
    it('creates a root while other file systems open the schema at the same time', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);
      const schema = `fs_${crypto.randomUUID().replaceAll('-', '_')}`;
      await install(dataSource, schema);

      const results = await Promise.allSettled(
        Array.from({ length: 3 }, () =>
          MssqlFs.open({
            queryable: dataSource,
            schema,
            root: '/workspace/project',
          }),
        ),
      );
      const systems = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result) =>
          result.status === 'fulfilled' ? 'opened' : result.reason.message,
        ),
        ['opened', 'opened', 'opened'],
      );
      await systems[0].writeFile('/notes.txt', 'shared');
      assert.strictEqual(await systems[2].readFile('/notes.txt'), 'shared');
    });

    it('adds a root while other file systems add it at the same time', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);
      const schema = `fs_${crypto.randomUUID().replaceAll('-', '_')}`;
      await install(dataSource, schema);
      await MssqlFs.open({ queryable: dataSource, schema, root: '/' });

      const results = await Promise.allSettled(
        Array.from({ length: 3 }, () =>
          MssqlFs.open({
            queryable: dataSource,
            schema,
            root: '/workspace/project',
          }),
        ),
      );
      const systems = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      );
      assert.deepStrictEqual(
        results.map((result) =>
          result.status === 'fulfilled' ? 'opened' : result.reason.message,
        ),
        ['opened', 'opened', 'opened'],
      );
      await systems[0].writeFile('/notes.txt', 'shared');
      assert.strictEqual(await systems[2].readFile('/notes.txt'), 'shared');
    });

    it('lets the next file system open after an open fails on a caller-owned data source', async (t) => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);
      const schema = `fs_${crypto.randomUUID().replaceAll('-', '_')}`;
      // Platform setup: a view where the declaration has a table makes the
      // open's check fail; no file-system operation can produce that state.
      await dataSource.query(`CREATE SCHEMA [${schema}]`, {});
      await dataSource.query(
        `CREATE VIEW [${schema}].[fs_entries] AS SELECT 1 AS path`,
        {},
      );
      await assert.rejects(
        MssqlFs.open({ queryable: dataSource, schema, root: '/' }),
        SchemaDriftError,
      );
      await dataSource.query(`DROP VIEW [${schema}].[fs_entries]`, {});
      await install(dataSource, schema);

      const fs = await untilAborted(
        MssqlFs.open({ queryable: dataSource, schema, root: '/' }),
        t.signal,
      );
      await fs.writeFile('/after.txt', 'opened');
      assert.strictEqual(await fs.readFile('/after.txt'), 'opened');
    });
  });

  describe('large file chunking', () => {
    it('should handle files larger than chunk size', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      const chunkSize = 1024;
      await install(dataSource);
      const fs = await MssqlFs.open({
        queryable: dataSource,
        root: '/',
        chunkSize,
      });
      const size = chunkSize * 3 + 500;
      const content = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        content[i] = i % 256;
      }

      await fs.writeFile('/large.bin', content);

      const result = await fs.readFileBuffer('/large.bin');
      assert.strictEqual(result.length, size);
      assert.deepStrictEqual(result, content);
    });
  });

  describe('root option', () => {
    it('should prefix paths with root', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await install(dataSource);
      const fs = await MssqlFs.open({
        queryable: dataSource,
        root: '/prefix',
      });
      await fs.writeFile('/file.txt', 'prefixed content');

      const content = await fs.readFile('/file.txt');
      assert.strictEqual(content, 'prefixed content');

      const allPaths = await fs.getAllPathsAsync();
      assert.ok(allPaths.includes('/prefix'), 'Should have /prefix directory');
      assert.ok(
        allPaths.includes('/prefix/file.txt'),
        'Should have /prefix/file.txt',
      );
    });

    it('should create root directory structure on initialization', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await install(dataSource);
      const fs = await MssqlFs.open({
        queryable: dataSource,
        root: '/chat/123/results',
      });
      const allPaths = await fs.getAllPathsAsync();

      assert.ok(allPaths.includes('/chat'), 'Should have /chat');
      assert.ok(allPaths.includes('/chat/123'), 'Should have /chat/123');
      assert.ok(
        allPaths.includes('/chat/123/results'),
        'Should have /chat/123/results',
      );
    });

    it('should isolate two instances with different roots', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await install(dataSource);
      const fs1 = await MssqlFs.open({
        queryable: dataSource,
        root: '/chat-1',
      });
      const fs2 = await MssqlFs.open({
        queryable: dataSource,
        root: '/chat-2',
      });

      await fs1.writeFile('/data.json', '{"chat": 1}');
      await fs2.writeFile('/data.json', '{"chat": 2}');

      assert.strictEqual(await fs1.readFile('/data.json'), '{"chat": 1}');
      assert.strictEqual(await fs2.readFile('/data.json'), '{"chat": 2}');
    });
  });

  describe('schema support', () => {
    it('should create tables in a custom schema', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await install(dataSource, 'custom_fs_schema');
      const fs = await MssqlFs.open({
        queryable: dataSource,
        root: '/',
        schema: 'custom_fs_schema',
      });
      await fs.writeFile('/schema-test.txt', 'custom schema data');

      const content = await fs.readFile('/schema-test.txt');
      assert.strictEqual(content, 'custom schema data');

      const tables = await dataSource.query(
        `
          SELECT TABLE_SCHEMA, TABLE_NAME
          FROM INFORMATION_SCHEMA.TABLES
          WHERE TABLE_SCHEMA = 'custom_fs_schema'
        `,
        {},
      );
      assert.ok(tables.length > 0);
      assert.ok(tables.every((r) => r.TABLE_SCHEMA === 'custom_fs_schema'));
    });

    it('should create schema in sys.schemas', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);

      await install(dataSource, 'ddl_created_fs_schema');
      await MssqlFs.open({
        queryable: dataSource,
        root: '/',
        schema: 'ddl_created_fs_schema',
      });
      assert.deepStrictEqual(
        await dataSource.query(
          `SELECT name FROM sys.schemas WHERE name = 'ddl_created_fs_schema'`,
          {},
        ),
        [{ name: 'ddl_created_fs_schema' }],
      );
    });

    it('should handle idempotent initialization', async () => {
      await using container = await testSqlServer.database();
      await using dataSource = new SqlServerDataSource(container.config);
      const options = {
        queryable: dataSource,
        root: '/',
        schema: 'idempotent_fs_schema',
      };
      // A host applies on every start: the second apply finds its tables
      // made, and a second open finds its root written.
      await install(dataSource, options.schema);
      await install(dataSource, options.schema);
      await MssqlFs.open(options);

      const fs = await MssqlFs.open(options);
      await fs.writeFile('/test.txt', 'idempotent');
      const content = await fs.readFile('/test.txt');
      assert.strictEqual(content, 'idempotent');
    });
  });
});
