import { describe, it } from '@zukhruf/parameterized-test';
import { ClickHouse as TestClickHouse } from '@zukhruf/testing/clickhouse';
import type { ServiceContainer } from '@zukhruf/testing/docker';
import assert from 'node:assert/strict';
import { z } from 'zod';

import {
  ClickHouse,
  ClickHouseSqlPolicyAnalyzer,
  constraints,
  indexes,
  info,
  rowCount,
  tables,
  views,
} from '@deepagents/text2sql/clickhouse';

const CLICKHOUSE_IMAGES =
  process.env.CLICKHOUSE_TEST_IMAGE !== undefined &&
  process.env.CLICKHOUSE_TEST_IMAGE !== ''
    ? [process.env.CLICKHOUSE_TEST_IMAGE]
    : [
        'clickhouse/clickhouse-server:25.8.28.1',
        'clickhouse/clickhouse-server:26.6.1.1193',
      ];
const DATABASE = 'analytics';
const USER = 'deepagents_test';
const PASSWORD = 'deepagents_test';
const NOT_READONLY_USER = 'deepagents_not_readonly';
const NOT_READONLY_PASSWORD = 'deepagents_not_readonly';

/** ClickHouse's HTTP JSON format: rows under `data`, a mid-stream error under `exception`. */
const clickHouseJsonResult = z.object({
  data: z.array(z.unknown()),
  exception: z.string().optional(),
});

// Fragment data as the text2sql schema fragments build it.
const namedData = z.object({ name: z.string() });
const childFragment = z.object({
  name: z.string(),
  data: z.record(z.string(), z.unknown()),
});
const dialectInfoData = z.object({
  dialect: z.string(),
  version: z.string().optional(),
  database: z.string().optional(),
});
const tableData = z.object({
  name: z.string(),
  rowCount: z.number().optional(),
  sizeHint: z.string().optional(),
  columns: z.array(childFragment),
  indexes: z.array(childFragment).optional(),
});
const viewData = z.object({
  name: z.string(),
  definition: z.string().optional(),
});

function dataName(data: unknown): string | undefined {
  return namedData.safeParse(data).data?.name;
}

// Immutable SQL only; each test seeds a fresh, independently owned server.
const SCHEMA_SQL = `
CREATE DATABASE ${DATABASE};
CREATE DATABASE archive;
CREATE TABLE ${DATABASE}.users
(
  id UInt64,
  name String,
  team_id UInt64,
  created_at DateTime DEFAULT now(),
  nickname Nullable(String),
  INDEX name_bloom name TYPE bloom_filter(0.01) GRANULARITY 1
)
ENGINE = MergeTree
ORDER BY id;
CREATE VIEW ${DATABASE}.active_users AS
SELECT id, name, team_id FROM ${DATABASE}.users;
CREATE TABLE ${DATABASE}.teams
(
  id UInt64,
  name String
)
ENGINE = MergeTree
ORDER BY id;
CREATE TABLE ${DATABASE}.secrets
(
  id UInt64,
  value String
)
ENGINE = MergeTree
ORDER BY id;
CREATE TABLE ${DATABASE}.Users
(
  id UInt64,
  secret String
)
ENGINE = MergeTree
ORDER BY id;
CREATE TABLE archive.secrets
(
  id UInt64,
  value String
)
ENGINE = MergeTree
ORDER BY id;
INSERT INTO ${DATABASE}.users (id, name, team_id)
VALUES (1, 'Ada', 10), (2, 'Grace', 20);
INSERT INTO ${DATABASE}.teams VALUES (10, 'Research'), (20, 'Platform');
CREATE FUNCTION deepagents_plus_one AS (value) -> value + 1;
CREATE ROLE deepagents_readonly;
GRANT SELECT ON ${DATABASE}.* TO deepagents_readonly;
GRANT SELECT ON archive.secrets TO deepagents_readonly;
GRANT SELECT ON system.data_skipping_indices TO deepagents_readonly;
GRANT SELECT ON system.functions TO deepagents_readonly;
ALTER ROLE deepagents_readonly SETTINGS readonly = 1;
CREATE USER ${USER}
IDENTIFIED WITH sha256_password BY '${PASSWORD}';
GRANT deepagents_readonly TO ${USER};
ALTER USER ${USER} DEFAULT ROLE deepagents_readonly;
CREATE USER ${NOT_READONLY_USER}
IDENTIFIED WITH sha256_password BY '${NOT_READONLY_PASSWORD}';
GRANT SELECT ON ${DATABASE}.* TO ${NOT_READONLY_USER};
`;

/** Creates the schema with clickhouse-client in the server's container. */
async function createSchema(service: ServiceContainer): Promise<void> {
  const { exitCode, output } = await service.container.exec({
    Cmd: ['clickhouse-client', '--multiquery', '--query', SCHEMA_SQL],
  });
  assert.strictEqual(exitCode, 0, output);
}

void describe.each(CLICKHOUSE_IMAGES, (CLICKHOUSE_IMAGE) =>
  describe(`ClickHouse adapter (${CLICKHOUSE_IMAGE})`, () => {
    it('executes a grounded SELECT through the public adapter', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => undefined,
        });

        const result = await adapter.execute(
          'SELECT id, name FROM users ORDER BY id',
        );

        assert.deepEqual(result, [
          { id: 1, name: 'Ada' },
          { id: 2, name: 'Grace' },
        ]);
      } finally {
        await container.cleanup();
      }
    });

    it('runs the readonly probe again after a probe fails', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const outages = [new Error('connection reset by peer')];
        const analyzer = new ClickHouseSqlPolicyAnalyzer(
          async (sql: string) => {
            const outage = outages.shift();
            if (outage) throw outage;
            const response = await fetch(endpoint, {
              method: 'POST',
              body: sql,
            });
            if (!response.ok) {
              throw new Error(await response.text());
            }
            const result = clickHouseJsonResult.parse(await response.json());
            if (result.exception !== undefined && result.exception !== '')
              throw new Error(result.exception);
            return result;
          },
        );
        const context = {
          async resolveAllowedEntities() {
            return [`${DATABASE}.users`];
          },
        };

        const first = await analyzer.analyze('SELECT name FROM users', context);
        const second = await analyzer.analyze(
          'SELECT name FROM users',
          context,
        );

        assert.equal(first?.kind, 'scope');
        assert.equal(second, null);
      } finally {
        await container.cleanup();
      }
    });

    it('introspects ClickHouse metadata through the public grounding surface', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [
            info(),
            tables({ filter: [`${DATABASE}.users`] }),
            views({ filter: [`${DATABASE}.active_users`] }),
            rowCount(),
            constraints(),
            indexes(),
          ],
          validate: async () => undefined,
        });

        const fragments = await adapter.introspect();
        const dialect = fragments.find(
          (fragment) => fragment.name === 'dialectInfo',
        );
        const users = fragments.find(
          (fragment) =>
            fragment.name === 'table' &&
            dataName(fragment.data) === `${DATABASE}.users`,
        );
        const activeUsers = fragments.find(
          (fragment) =>
            fragment.name === 'view' &&
            dataName(fragment.data) === `${DATABASE}.active_users`,
        );
        const dialectData = dialectInfoData.parse(dialect?.data);
        const usersData = tableData.parse(users?.data);
        const activeUsersData = viewData.parse(activeUsers?.data);

        assert.equal(dialectData.dialect, 'clickhouse');
        assert.match(String(dialectData.version), /^\d+\.\d+\./);
        assert.equal(dialectData.database, DATABASE);
        assert.equal(usersData.rowCount, 2);
        assert.equal(usersData.sizeHint, 'tiny');

        const columns = usersData.columns;
        assert.deepEqual(
          columns.find((column) => column.data.name === 'id')?.data,
          {
            name: 'id',
            type: 'UInt64',
            pk: true,
            notNull: true,
            indexed: true,
          },
        );
        assert.deepEqual(
          columns.find((column) => column.data.name === 'created_at')?.data,
          {
            name: 'created_at',
            type: 'DateTime',
            notNull: true,
            default: 'now()',
          },
        );
        assert.deepEqual(
          columns.find((column) => column.data.name === 'nickname')?.data,
          { name: 'nickname', type: 'Nullable(String)' },
        );

        assert.deepEqual(
          usersData.indexes?.map((index) => index.data),
          [
            { name: 'PRIMARY_KEY', columns: ['id'], type: 'PRIMARY_KEY' },
            {
              name: 'name_bloom',
              columns: ['name'],
              type: 'bloom_filter(0.01)',
            },
          ],
        );
        assert.match(String(activeUsersData.definition), /^CREATE VIEW/);
      } finally {
        await container.cleanup();
      }
    });

    it('rejects an out-of-scope relation in an unused CTE before validation', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const databaseQueries: string[] = [];
        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          databaseQueries.push(sql);
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = `
        WITH
          visible AS (SELECT * FROM users),
          hidden AS (SELECT * FROM secrets)
        SELECT * FROM visible
      `;

        const result = await adapter.validate(sql);
        await assert.rejects(
          () => adapter.execute(sql),
          (error: unknown) =>
            Error.isError(error) && error.name === 'SQLScopeError',
        );

        assert.equal(validatorCalls, 0);
        assert.strictEqual(result?.kind, 'scope');
        assert.equal(result.payload.error_type, 'OUT_OF_SCOPE');
        assert.match(JSON.stringify(result.payload), /secrets/);
        assert.ok(!databaseQueries.includes(sql));
        assert.equal(
          databaseQueries.filter((queryText) =>
            queryText.startsWith('EXPLAIN AST'),
          ).length,
          2,
        );
      } finally {
        await container.cleanup();
      }
    });

    it('rejects mutation SQL before it reaches the consumer executor', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const databaseQueries: string[] = [];
        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          databaseQueries.push(sql);
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => undefined,
        });
        const sql = "INSERT INTO users VALUES (3, 'Linus', 30)";

        await assert.rejects(
          () => adapter.execute(sql),
          (error: unknown) =>
            Error.isError(error) && error.name === 'SQLReadOnlyError',
        );
        assert.ok(!databaseQueries.includes(sql));
      } finally {
        await container.cleanup();
      }
    });

    it('rejects a connection whose effective readonly setting is not 1', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const queries: string[] = [];
        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', NOT_READONLY_USER);
        endpoint.searchParams.set('password', NOT_READONLY_PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');
        const notReadonlyQuery = async (sql: string) => {
          queries.push(sql);
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) throw new Error(await response.text());
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };
        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: notReadonlyQuery,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = 'SELECT * FROM users';

        const validation = await adapter.validate(sql);
        await assert.rejects(
          () => adapter.execute(sql),
          (error: unknown) =>
            Error.isError(error) && error.name === 'SQLScopeError',
        );

        assert.strictEqual(validation?.kind, 'scope');
        assert.equal(validation.payload.error_type, 'SQL_SCOPE_PARSE_ERROR');
        assert.match(JSON.stringify(validation.payload), /readonly = 1/);
        assert.equal(validatorCalls, 0);
        assert.ok(!queries.includes(sql));
        // Fail-closed: only the readonly probe reaches the connection. A
        // failed probe runs again on the next call, so it may run twice.
        assert.deepEqual(
          new Set(queries),
          new Set([
            "SELECT getSetting('readonly') AS readonly, currentDatabase() AS database",
          ]),
        );
      } finally {
        await container.cleanup();
      }
    });

    void it.each(
      [
        'SELECT * FROM numbers(10)',
        "SELECT * FROM file('fixture.csv', CSV, 'value String')",
        "SELECT * FROM url('https://example.com/data.csv', CSV, 'value String')",
        "SELECT * FROM s3('https://example.com/bucket/file.csv', CSV, 'value String')",
        "SELECT * FROM remote('127.0.0.1', 'analytics.users')",
      ],
      (sql) =>
        it(`rejects the table function in ${JSON.stringify(sql)} before it reaches the consumer validator`, async () => {
          const container = await new TestClickHouse({
            environment: process.env,
            image: CLICKHOUSE_IMAGE,
          }).start();
          try {
            await createSchema(container);

            const databaseQueries: string[] = [];
            const endpoint = new URL(
              `http://${container.host}:${container.port}/`,
            );
            endpoint.searchParams.set('user', USER);
            endpoint.searchParams.set('password', PASSWORD);
            endpoint.searchParams.set('database', DATABASE);
            endpoint.searchParams.set('default_format', 'JSON');

            const query = async (sql: string) => {
              databaseQueries.push(sql);
              const response = await fetch(endpoint, {
                method: 'POST',
                body: sql,
              });
              if (!response.ok) {
                throw new Error(await response.text());
              }
              const result = clickHouseJsonResult.parse(await response.json());
              if (result.exception !== undefined && result.exception !== '')
                throw new Error(result.exception);
              return result;
            };

            let validatorCalls = 0;
            const adapter = new ClickHouse({
              defaultDatabase: DATABASE,
              execute: query,
              grounding: [],
              validate: async () => {
                validatorCalls++;
              },
            });

            assert.deepEqual(await adapter.validate(sql), {
              kind: 'read-only',
              message: 'only SELECT or WITH queries allowed',
            });
            assert.ok(!databaseQueries.includes(sql));

            assert.equal(validatorCalls, 0);
            assert.ok(
              !databaseQueries.some((queryText) =>
                queryText.startsWith('EXPLAIN QUERY TREE'),
              ),
            );
          } finally {
            await container.cleanup();
          }
        }),
    );

    void it.each(
      [
        "SELECT * FROM users INTO OUTFILE '/tmp/users.tsv'",
        'ALTER TABLE users DELETE WHERE id = 1',
        'SELECT * FROM users; SELECT * FROM users',
        'SELECT FROM users',
      ],
      (sql) =>
        it(`rejects ${JSON.stringify(sql)}: outfile, mutations, multiple statements, and malformed SQL`, async () => {
          const container = await new TestClickHouse({
            environment: process.env,
            image: CLICKHOUSE_IMAGE,
          }).start();
          try {
            await createSchema(container);

            const databaseQueries: string[] = [];
            const endpoint = new URL(
              `http://${container.host}:${container.port}/`,
            );
            endpoint.searchParams.set('user', USER);
            endpoint.searchParams.set('password', PASSWORD);
            endpoint.searchParams.set('database', DATABASE);
            endpoint.searchParams.set('default_format', 'JSON');

            const query = async (sql: string) => {
              databaseQueries.push(sql);
              const response = await fetch(endpoint, {
                method: 'POST',
                body: sql,
              });
              if (!response.ok) {
                throw new Error(await response.text());
              }
              const result = clickHouseJsonResult.parse(await response.json());
              if (result.exception !== undefined && result.exception !== '')
                throw new Error(result.exception);
              return result;
            };

            let validatorCalls = 0;
            const adapter = new ClickHouse({
              defaultDatabase: DATABASE,
              execute: query,
              grounding: [tables({ filter: [`${DATABASE}.users`] })],
              validate: async () => {
                validatorCalls++;
              },
            });

            const result = await adapter.validate(sql);
            assert.ok(
              result?.kind === 'read-only'
                ? result.message === 'only SELECT or WITH queries allowed'
                : result?.kind === 'scope' &&
                    result.payload.error_type === 'SQL_SCOPE_PARSE_ERROR',
            );
            assert.ok(!databaseQueries.includes(sql));
            assert.equal(validatorCalls, 0);
          } finally {
            await container.cleanup();
          }
        }),
    );

    void it.each(
      [
        {
          sql: 'SELECT * EXCEPT team_id FROM users',
          unknownNode: 'ColumnsTransformerList',
        },
        {
          sql: 'SELECT id FROM users ORDER BY id WITH FILL FROM 0 TO 10 STEP 1',
          unknownNode: 'FILL FROM',
        },
      ],
      (fixture) =>
        it(`fails closed on the unapproved real AST or query-tree node ${fixture.unknownNode}`, async () => {
          const container = await new TestClickHouse({
            environment: process.env,
            image: CLICKHOUSE_IMAGE,
          }).start();
          try {
            await createSchema(container);

            const databaseQueries: string[] = [];
            const endpoint = new URL(
              `http://${container.host}:${container.port}/`,
            );
            endpoint.searchParams.set('user', USER);
            endpoint.searchParams.set('password', PASSWORD);
            endpoint.searchParams.set('database', DATABASE);
            endpoint.searchParams.set('default_format', 'JSON');

            const query = async (sql: string) => {
              databaseQueries.push(sql);
              const response = await fetch(endpoint, {
                method: 'POST',
                body: sql,
              });
              if (!response.ok) {
                throw new Error(await response.text());
              }
              const result = clickHouseJsonResult.parse(await response.json());
              if (result.exception !== undefined && result.exception !== '')
                throw new Error(result.exception);
              return result;
            };

            let validatorCalls = 0;
            const adapter = new ClickHouse({
              defaultDatabase: DATABASE,
              execute: query,
              grounding: [tables({ filter: [`${DATABASE}.users`] })],
              validate: async () => {
                validatorCalls++;
              },
            });

            const result = await adapter.validate(fixture.sql);
            assert.strictEqual(result?.kind, 'scope');
            assert.equal(result.payload.error_type, 'SQL_SCOPE_PARSE_ERROR');
            assert.match(
              JSON.stringify(result.payload),
              new RegExp(fixture.unknownNode),
            );
            assert.ok(!databaseQueries.includes(fixture.sql));
            assert.equal(validatorCalls, 0);
          } finally {
            await container.cleanup();
          }
        }),
    );

    it('rejects non-system functions before they reach the consumer validator', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const databaseQueries: string[] = [];
        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          databaseQueries.push(sql);
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = 'SELECT deepagents_plus_one(id) FROM users';

        const result = await adapter.validate(sql);

        assert.deepEqual(result, {
          kind: 'read-only',
          message: 'only SELECT or WITH queries allowed',
        });
        assert.equal(validatorCalls, 0);
        assert.ok(!databaseQueries.includes(sql));
        assert.ok(
          databaseQueries.some((queryText) =>
            queryText.includes('system.functions'),
          ),
        );
      } finally {
        await container.cleanup();
      }
    });

    void it.each(
      [
        "SELECT dictGet('missing_dictionary', 'value', id) FROM users",
        "SELECT joinGet('missing_join', 'value', id) FROM users",
      ],
      (sql) =>
        it(`rejects the scalar function call ${JSON.stringify(sql)}, whose data source bypasses relation scope`, async () => {
          const container = await new TestClickHouse({
            environment: process.env,
            image: CLICKHOUSE_IMAGE,
          }).start();
          try {
            await createSchema(container);

            const databaseQueries: string[] = [];
            const endpoint = new URL(
              `http://${container.host}:${container.port}/`,
            );
            endpoint.searchParams.set('user', USER);
            endpoint.searchParams.set('password', PASSWORD);
            endpoint.searchParams.set('database', DATABASE);
            endpoint.searchParams.set('default_format', 'JSON');

            const query = async (sql: string) => {
              databaseQueries.push(sql);
              const response = await fetch(endpoint, {
                method: 'POST',
                body: sql,
              });
              if (!response.ok) {
                throw new Error(await response.text());
              }
              const result = clickHouseJsonResult.parse(await response.json());
              if (result.exception !== undefined && result.exception !== '')
                throw new Error(result.exception);
              return result;
            };

            let validatorCalls = 0;
            const adapter = new ClickHouse({
              defaultDatabase: DATABASE,
              execute: query,
              grounding: [tables({ filter: [`${DATABASE}.users`] })],
              validate: async () => {
                validatorCalls++;
              },
            });

            assert.deepEqual(await adapter.validate(sql), {
              kind: 'read-only',
              message: 'only SELECT or WITH queries allowed',
            });
            assert.ok(!databaseQueries.includes(sql));
            assert.equal(validatorCalls, 0);
            assert.ok(
              !databaseQueries.some((sql) =>
                sql.startsWith('EXPLAIN QUERY TREE'),
              ),
            );
          } finally {
            await container.cleanup();
          }
        }),
    );

    it('validates a join when both resolved physical tables are grounded', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [
            tables({ filter: [`${DATABASE}.users`, `${DATABASE}.teams`] }),
          ],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = `
        SELECT u.name, t.name
        FROM users AS u
        JOIN teams AS t ON u.team_id = t.id
      `;

        assert.equal(await adapter.validate(sql), undefined);
        assert.equal(validatorCalls, 1);
      } finally {
        await container.cleanup();
      }
    });

    it('validates ClickHouse-specific read clauses with known tree shapes', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = `
        SELECT team_id, count() AS total
        FROM users
        ARRAY JOIN [1] AS expanded
        PREWHERE id > 0
        WHERE name != ''
        GROUP BY team_id
        HAVING total > 0
        ORDER BY total DESC
        LIMIT 1 BY team_id
        LIMIT 10 OFFSET 0
      `;

        assert.equal(await adapter.validate(sql), undefined);
        assert.equal(validatorCalls, 1);
      } finally {
        await container.cleanup();
      }
    });

    it('validates window functions and QUALIFY with known tree shapes', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = `
        SELECT
          id,
          row_number() OVER (PARTITION BY team_id ORDER BY id) AS rn
        FROM users
        QUALIFY rn = 1
      `;

        assert.equal(await adapter.validate(sql), undefined);
        assert.equal(validatorCalls, 1);
      } finally {
        await container.cleanup();
      }
    });

    it('rejects an out-of-scope relation inside a union', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = 'SELECT id FROM users UNION ALL SELECT id FROM secrets';

        const result = await adapter.validate(sql);

        assert.equal(validatorCalls, 0);
        assert.strictEqual(result?.kind, 'scope');
        assert.equal(result.payload.error_type, 'OUT_OF_SCOPE');
        assert.match(JSON.stringify(result.payload), /secrets/);
      } finally {
        await container.cleanup();
      }
    });

    it('compares physical relation names with ClickHouse case sensitivity', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });

        const result = await adapter.validate('SELECT * FROM Users');

        assert.equal(validatorCalls, 0);
        assert.strictEqual(result?.kind, 'scope');
        assert.equal(result.payload.error_type, 'OUT_OF_SCOPE');
        assert.match(JSON.stringify(result.payload), /analytics\.Users/);
      } finally {
        await container.cleanup();
      }
    });

    it('qualifies unused syntactic relations with the effective database', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: ['archive.secrets'] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = `
        WITH hidden AS (SELECT * FROM secrets)
        SELECT * FROM archive.secrets
      `;

        const result = await adapter.validate(sql);

        assert.equal(validatorCalls, 0);
        assert.strictEqual(result?.kind, 'scope');
        assert.equal(result.payload.error_type, 'OUT_OF_SCOPE');
        assert.match(JSON.stringify(result.payload), /analytics\.secrets/);
      } finally {
        await container.cleanup();
      }
    });

    it('rejects an out-of-scope relation inside a subquery', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [tables({ filter: [`${DATABASE}.users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });
        const sql = 'SELECT id FROM users WHERE id IN (SELECT id FROM secrets)';

        const result = await adapter.validate(sql);

        assert.equal(validatorCalls, 0);
        assert.strictEqual(result?.kind, 'scope');
        assert.equal(result.payload.error_type, 'OUT_OF_SCOPE');
        assert.match(JSON.stringify(result.payload), /secrets/);
      } finally {
        await container.cleanup();
      }
    });

    it('validates a grounded view resolved in the default database', async () => {
      const container = await new TestClickHouse({
        environment: process.env,
        image: CLICKHOUSE_IMAGE,
      }).start();
      try {
        await createSchema(container);

        const endpoint = new URL(`http://${container.host}:${container.port}/`);
        endpoint.searchParams.set('user', USER);
        endpoint.searchParams.set('password', PASSWORD);
        endpoint.searchParams.set('database', DATABASE);
        endpoint.searchParams.set('default_format', 'JSON');

        const query = async (sql: string) => {
          const response = await fetch(endpoint, { method: 'POST', body: sql });
          if (!response.ok) {
            throw new Error(await response.text());
          }
          const result = clickHouseJsonResult.parse(await response.json());
          if (result.exception !== undefined && result.exception !== '')
            throw new Error(result.exception);
          return result;
        };

        let validatorCalls = 0;
        const adapter = new ClickHouse({
          defaultDatabase: DATABASE,
          execute: query,
          grounding: [views({ filter: [`${DATABASE}.active_users`] })],
          validate: async () => {
            validatorCalls++;
          },
        });

        assert.equal(
          await adapter.validate('SELECT * FROM active_users'),
          undefined,
        );
        assert.equal(validatorCalls, 1);
      } finally {
        await container.cleanup();
      }
    });
  }),
);
