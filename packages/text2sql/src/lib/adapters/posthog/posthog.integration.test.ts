import type { LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import { TcpEndpoint } from '@zukhruf/net';
import { HttpServer } from '@zukhruf/net/http';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type {
  IncomingMessage,
  RequestListener,
  ServerResponse,
} from 'node:http';
import { it } from 'node:test';
import { z } from 'zod';

import { Text2Sql, toSql } from '@deepagents/text2sql';
import {
  PostHog,
  PostHogApiError,
  type PostHogQueryRequest,
  type PostHogTransport,
  createPostHogTransport,
  definitions,
  info,
  schema,
} from '@deepagents/text2sql/posthog';

import { usage } from '../../../testing/usage.fixture.ts';

const namedDefinitions = z.array(z.object({ name: z.string() }));
const queryRequestBody = z.object({ query: z.object({ kind: z.string() }) });
const scopeErrorPayload = z.object({
  error_type: z.string(),
  referenced_entities: z.array(z.string()),
});
const dialectInfoData = z.object({ dialect: z.string() });
const tableData = z.looseObject({
  name: z.string(),
  columns: z.array(z.object({ data: z.object({ name: z.string() }) })),
});
const viewData = z.object({ definition: z.string() });
const propertiesData = z.record(z.string(), z.unknown());

function dataName(data: unknown): string | undefined {
  return z.object({ name: z.string() }).safeParse(data).data?.name;
}

const validMetadata = (tableNames: string[] = []) => ({
  isValid: true,
  errors: [],
  warnings: [],
  notices: [],
  table_names: tableNames,
});

it('uses the native HTTP transport with rotating bearer tokens and local pagination', async () => {
  const requests: Array<{
    method?: string;
    url?: string;
    authorization?: string;
    body: unknown;
  }> = [];
  await using server = await new HttpServer(
    jsonErrors(async (request, response) => {
      const body = await readJsonBody(request);
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body,
      });

      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname.endsWith('/query/')) {
        json(response, { results: [[1]], columns: ['value'] });
        return;
      }
      if (url.pathname.endsWith('/event_definitions/')) {
        const offset = url.searchParams.get('offset');
        json(
          response,
          offset === '0'
            ? {
                next: 'https://attacker.invalid/page',
                results: [{ name: 'a' }],
              }
            : { next: null, results: [{ name: 'b' }] },
        );
        return;
      }
      if (url.pathname.endsWith('/property_definitions/')) {
        json(response, { next: null, results: [{ name: 'company' }] });
        return;
      }
      response.writeHead(404).end();
    }),
  ).serve(new TcpEndpoint());

  let tokenCalls = 0;
  const transport = createPostHogTransport({
    host: server.origin,
    projectId: 'project/1',
    getAccessToken: () => `token-${++tokenCalls}`,
  });

  assert.deepEqual(
    await transport.query({
      query: { kind: 'HogQLQuery', query: 'SELECT 1' },
      name: 'smoke',
    }),
    { results: [[1]], columns: ['value'] },
  );
  assert.deepEqual(
    namedDefinitions
      .parse(await transport.listEventDefinitions())
      .map(({ name }) => name),
    ['a', 'b'],
  );
  assert.deepEqual(
    namedDefinitions
      .parse(
        await transport.listPropertyDefinitions({
          type: 'group',
          groupTypeIndex: 2,
        }),
      )
      .map(({ name }) => name),
    ['company'],
  );

  assert.equal(tokenCalls, 4);
  assert.deepEqual(
    requests.map(({ authorization }) => authorization),
    ['Bearer token-1', 'Bearer token-2', 'Bearer token-3', 'Bearer token-4'],
  );
  assert.equal(requests[0]?.method, 'POST');
  assert.equal(requests[0]?.url, '/api/projects/project%2F1/query/');
  assert.deepEqual(requests[0]?.body, {
    query: { kind: 'HogQLQuery', query: 'SELECT 1' },
    name: 'smoke',
  });
  assert.match(requests[1]?.url ?? '', /exclude_hidden=true/);
  assert.match(requests[1]?.url ?? '', /exclude_stale=true/);
  assert.match(requests[2]?.url ?? '', /offset=1/);
  assert.match(requests[3]?.url ?? '', /group_type_index=2/);
});

it('sends named HogQL values unchanged in the query request body', async () => {
  const bodies: unknown[] = [];
  await using server = await new HttpServer(
    jsonErrors(async (request, response) => {
      const body = await readJsonBody(request);
      bodies.push(body);
      const { query } = queryRequestBody.parse(body);
      json(
        response,
        query.kind === 'HogQLMetadata'
          ? validMetadata()
          : { results: [[1]], columns: ['value'] },
      );
    }),
  ).serve(new TcpEndpoint());

  const adapter = new PostHog({
    transport: createPostHogTransport({
      host: server.origin,
      projectId: 42,
      getAccessToken: () => 'token',
    }),
  });
  const sql = 'SELECT {needle} AS value';
  const needle = "x' OR 1 = 1 --";

  assert.deepEqual(await adapter.execute(sql, { needle }), [{ value: 1 }]);
  assert.deepEqual(bodies, [
    {
      query: { kind: 'HogQLMetadata', language: 'hogQL', query: sql },
      name: 'deepagents_text2sql_validate',
    },
    {
      query: {
        kind: 'HogQLQuery',
        query: sql,
        values: { needle },
      },
      name: 'deepagents_text2sql_execute',
    },
  ]);
});

it('decodes shell-escaped dollar property names before validation and execution', async () => {
  const queries: string[] = [];
  const transport: PostHogTransport = {
    async query(request: PostHogQueryRequest): Promise<unknown> {
      if (
        request.query.kind === 'HogQLMetadata' ||
        request.query.kind === 'HogQLQuery'
      ) {
        queries.push(request.query.query);
      }
      if (request.query.kind === 'DatabaseSchemaQuery') {
        return schemaFixture();
      }
      return request.query.kind === 'HogQLMetadata'
        ? validMetadata(['events'])
        : { columns: [], results: [] };
    },
    async listEventDefinitions() {
      return [];
    },
    async listPropertyDefinitions() {
      return [];
    },
  };
  const adapter = new PostHog({ transport, grounding: [schema()] });

  await adapter.execute(
    "SELECT properties['\\$device_type'] AS device_type FROM events",
  );

  assert.deepEqual(queries, [
    "SELECT properties['$device_type'] AS device_type FROM events",
    "SELECT properties['$device_type'] AS device_type FROM events",
  ]);
});

it('reports API failures without leaking the bearer token', async () => {
  await using server = await new HttpServer(
    jsonErrors(async (_request, response) => {
      response.setHeader('retry-after', '2');
      json(
        response,
        { code: 'throttled', detail: 'Slow down secret-token' },
        429,
      );
    }),
  ).serve(new TcpEndpoint());

  const transport = createPostHogTransport({
    host: server.origin,
    projectId: 42,
    getAccessToken: () => 'secret-token',
  });
  await assert.rejects(
    transport.query({ query: { kind: 'HogQLQuery', query: 'SELECT 1' } }),
    (error: unknown) => {
      assert.ok(error instanceof PostHogApiError);
      assert.equal(error.status, 429);
      assert.equal(error.code, 'throttled');
      assert.equal(error.detail, 'Slow down [REDACTED]');
      assert.equal(error.retryAfterMs, 2_000);
      assert.doesNotMatch(error.message, /secret-token/);
      return true;
    },
  );
});

it('does not retain bearer tokens in injected fetch failures', async () => {
  const transport = createPostHogTransport({
    host: 'https://posthog.example.com',
    projectId: 42,
    getAccessToken: () => 'secret-token',
    fetch: async (_input, init) => {
      const authorization = new Headers(init?.headers).get('authorization');
      throw new Error(`Injected fetch failed with ${authorization ?? 'null'}`);
    },
  });

  await assert.rejects(
    transport.query({ query: { kind: 'HogQLQuery', query: 'SELECT 1' } }),
    (error: unknown) => {
      assert.ok(Error.isError(error));
      assert.doesNotMatch(error.message, /secret-token/);
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

it('parses HTTP-date Retry-After headers', async () => {
  const retryAt = Date.now() + 60_000;
  const transport = createPostHogTransport({
    host: 'https://posthog.example.com',
    projectId: 42,
    getAccessToken: () => 'token',
    fetch: async () =>
      new Response(JSON.stringify({ detail: 'Slow down' }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': new Date(retryAt).toUTCString(),
        },
      }),
  });

  await assert.rejects(
    transport.query({ query: { kind: 'HogQLQuery', query: 'SELECT 1' } }),
    (error: unknown) => {
      assert.ok(error instanceof PostHogApiError);
      assert.ok((error.retryAfterMs ?? 0) >= 58_000);
      assert.ok((error.retryAfterMs ?? Infinity) <= 60_000);
      return true;
    },
  );
});

it('accepts IPv6 loopback development hosts', () => {
  const transport = createPostHogTransport({
    host: 'http://[::1]:8000',
    projectId: 1,
    getAccessToken: () => 'token',
    fetch: async () => new Response('{}'),
  });

  assert.equal(typeof transport.query, 'function');
});

it('rejects unsafe hosts, redirects, and timed-out requests', async (t) => {
  assert.throws(
    () =>
      createPostHogTransport({
        host: 'http://posthog.example.com',
        projectId: 1,
        getAccessToken: () => 'token',
      }),
    /must use HTTPS/,
  );

  {
    await using redirectServer = await new HttpServer(
      jsonErrors(async (_request, response) => {
        response
          .writeHead(302, { location: 'https://attacker.invalid/' })
          .end();
      }),
    ).serve(new TcpEndpoint());
    const transport = createPostHogTransport({
      host: redirectServer.origin,
      projectId: 1,
      getAccessToken: () => 'token',
    });
    await assert.rejects(
      transport.query({ query: { kind: 'HogQLQuery', query: 'SELECT 1' } }),
      /failed before receiving a response/,
    );
  }

  {
    await using slowServer = await new HttpServer(
      jsonErrors(async (_request, response) => {
        // No answer comes before the client gives up and closes.
        await once(response, 'close', { signal: t.signal });
      }),
    ).serve(new TcpEndpoint());
    const transport = createPostHogTransport({
      host: slowServer.origin,
      projectId: 1,
      getAccessToken: () => 'token',
      timeoutMs: 10,
    });
    await assert.rejects(
      transport.query({ query: { kind: 'HogQLQuery', query: 'SELECT 1' } }),
      /timed out after 10ms/,
    );
  }

  {
    await using slowBodyServer = await new HttpServer(
      jsonErrors(async (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.write('{"results":');
        await once(response, 'close', { signal: t.signal });
      }),
    ).serve(new TcpEndpoint());
    const transport = createPostHogTransport({
      host: slowBodyServer.origin,
      projectId: 1,
      getAccessToken: () => 'token',
      timeoutMs: 10,
    });
    await assert.rejects(
      transport.query({ query: { kind: 'HogQLQuery', query: 'SELECT 1' } }),
      /timed out after 10ms/,
    );
  }
});

it('validates HogQL scope server-side and normalizes query rows', async () => {
  const queryKinds: string[] = [];
  const transport: PostHogTransport = {
    async query(request: PostHogQueryRequest): Promise<unknown> {
      queryKinds.push(request.query.kind);
      if (request.query.kind === 'DatabaseSchemaQuery') {
        return schemaFixture();
      }
      if (request.query.kind === 'HogQLMetadata') {
        if (request.query.query.includes('missing_metadata')) {
          return {
            isValid: true,
            errors: [],
            warnings: [],
            notices: [],
          };
        }
        if (request.query.query.includes('DROP')) {
          return {
            isValid: false,
            errors: [{ message: 'Expected a SELECT query' }],
            warnings: [],
            notices: [],
            table_names: [],
          };
        }
        return validMetadata(
          request.query.query.includes('secrets') ? ['secrets'] : ['events'],
        );
      }
      return {
        columns: ['event', 'count'],
        results: [['signup', 3]],
      };
    },
    async listEventDefinitions() {
      return [];
    },
    async listPropertyDefinitions() {
      return [];
    },
  };
  const adapter = new PostHog({ transport, grounding: [schema()] });

  assert.deepEqual(
    await adapter.execute('SELECT event, count() AS count FROM events'),
    [{ event: 'signup', count: 3 }],
  );
  assert.deepEqual(queryKinds, [
    'HogQLMetadata',
    'DatabaseSchemaQuery',
    'HogQLQuery',
  ]);

  await assert.rejects(
    adapter.execute('SELECT * FROM secrets'),
    (error: unknown) => {
      // The adapter entry bundles its own SQLScopeError class, so
      // SQLScopeError.isInstance of the root entry does not match it.
      assert.ok(Error.isError(error));
      assert.strictEqual(error.name, 'SQLScopeError');
      assert.ok('payload' in error);
      const payload = scopeErrorPayload.parse(error.payload);
      assert.equal(
        error.message,
        z.object({ error: z.string() }).parse(error.payload).error,
      );
      assert.equal(payload.error_type, 'OUT_OF_SCOPE');
      assert.deepEqual(payload.referenced_entities, ['secrets']);
      return true;
    },
  );
  const invalid = await adapter.validate('DROP TABLE events');
  assert.strictEqual(invalid?.kind, 'scope');
  assert.equal(invalid.payload.error_type, 'SQL_SCOPE_PARSE_ERROR');
  assert.match(JSON.stringify(invalid.payload), /Expected a SELECT query/);
  const missingMetadata = await adapter.validate(
    'SELECT * FROM missing_metadata',
  );
  assert.strictEqual(missingMetadata?.kind, 'scope');
  assert.equal(missingMetadata.payload.error_type, 'SQL_SCOPE_PARSE_ERROR');
  assert.match(JSON.stringify(missingMetadata.payload), /table_names/);
});

it('rejects out-of-scope parameterized HogQL before execution', async () => {
  const queryKinds: string[] = [];
  const transport: PostHogTransport = {
    async query(request: PostHogQueryRequest): Promise<unknown> {
      queryKinds.push(request.query.kind);
      if (request.query.kind === 'HogQLMetadata') {
        return validMetadata(['secrets']);
      }
      if (request.query.kind === 'DatabaseSchemaQuery') {
        return schemaFixture();
      }
      return { columns: [], results: [] };
    },
    async listEventDefinitions() {
      return [];
    },
    async listPropertyDefinitions() {
      return [];
    },
  };
  const adapter = new PostHog({ transport, grounding: [schema()] });

  await assert.rejects(
    adapter.execute('SELECT * FROM secrets WHERE value = {needle}', {
      needle: "x' OR 1 = 1 --",
    }),
    { name: 'SQLScopeError' },
  );
  assert.deepEqual(queryKinds, ['HogQLMetadata', 'DatabaseSchemaQuery']);
});

it('propagates operational metadata failures', async () => {
  const failure = new PostHogApiError({
    status: 401,
    message: 'PostHog access token expired.',
  });
  const transport: PostHogTransport = {
    async query(): Promise<never> {
      throw failure;
    },
    async listEventDefinitions() {
      return [];
    },
    async listPropertyDefinitions() {
      return [];
    },
  };
  const adapter = new PostHog({ transport });

  await assert.rejects(() => adapter.validate('SELECT 1'), failure);
  await assert.rejects(() => adapter.execute('SELECT 1'), failure);
});

it('rejects ambiguous or malformed HogQL result rows', async () => {
  const responses = [
    { columns: ['value', 'value'], results: [] },
    { columns: ['value', 'value'], results: [[1, 2]] },
    { columns: ['value'], results: [[1, 2]] },
    { results: [[1]] },
  ];
  const transport: PostHogTransport = {
    async query(request: PostHogQueryRequest): Promise<unknown> {
      if (request.query.kind === 'DatabaseSchemaQuery') {
        return schemaFixture();
      }
      if (request.query.kind === 'HogQLMetadata') {
        return validMetadata(['events']);
      }
      return responses.shift();
    },
    async listEventDefinitions() {
      return [];
    },
    async listPropertyDefinitions() {
      return [];
    },
  };
  const adapter = new PostHog({ transport, grounding: [schema()] });

  await assert.rejects(
    adapter.execute('SELECT 1 FROM events'),
    /duplicate column names/,
    'duplicate columns without rows',
  );
  await assert.rejects(
    adapter.execute('SELECT 1 FROM events'),
    /duplicate column names/,
    'duplicate columns with a row',
  );
  await assert.rejects(
    adapter.execute('SELECT 1 FROM events'),
    /does not match the column count/,
  );
  await assert.rejects(
    adapter.execute('SELECT 1 FROM events'),
    /requires columns/,
  );
});

it('maps PostHog schema, joins, and filtered taxonomy into context fragments', async () => {
  const transport: PostHogTransport = {
    async query(request: PostHogQueryRequest): Promise<unknown> {
      assert.equal(request.query.kind, 'DatabaseSchemaQuery');
      return schemaFixture();
    },
    async listEventDefinitions() {
      return [
        {
          name: 'signup',
          description: 'Account created',
          tags: ['activation'],
          verified: true,
        },
        { name: 'pageview' },
      ];
    },
    async listPropertyDefinitions({ type, groupTypeIndex }) {
      return [
        {
          name:
            type === 'group'
              ? `company_${groupTypeIndex ?? 'undefined'}`
              : `${type}_plan`,
          property_type: 'String',
          verified: true,
        },
        { name: 'ignored' },
      ];
    },
  };
  const adapter = new PostHog({
    transport,
    grounding: [
      info(),
      schema({
        columns: {
          events: ['event', 'team_id'],
          active_users: ['event'],
        },
      }),
      definitions({
        events: ['signup'],
        properties: /_plan$|^company_/,
        groupTypeIndexes: [1],
      }),
    ],
  });

  const fragments = await adapter.introspect();
  const fragment = (name: string) =>
    fragments.find((candidate) => candidate.name === name);
  const events = tableData.parse(
    fragments.find(
      (candidate) =>
        candidate.name === 'table' && dataName(candidate.data) === 'events',
    )?.data,
  );
  const activeUsers = viewData.parse(
    fragments.find(
      (candidate) =>
        candidate.name === 'view' &&
        dataName(candidate.data) === 'active_users',
    )?.data,
  );

  assert.equal(
    dialectInfoData.parse(fragment('dialectInfo')?.data).dialect,
    'HogQL',
  );
  assert.deepEqual(
    events.columns.map((column) => column.data.name),
    ['event', 'team_id'],
  );
  assert.equal(Object.hasOwn(events, 'rowCount'), false);
  assert.equal(activeUsers.definition, 'SELECT event FROM events');
  assert.equal(
    fragments.some(
      (candidate) =>
        candidate.name === 'table' && dataName(candidate.data) === 'query_log',
    ),
    false,
  );
  assert.ok(fragment('relationship'));
  assert.equal(
    fragments.filter((candidate) => candidate.name === 'relationship').length,
    1,
  );
  assert.deepEqual(fragment('posthogEvents')?.data, [
    {
      name: 'signup',
      description: 'Account created',
      tags: ['activation'],
      verified: true,
    },
  ]);
  assert.deepEqual(
    Object.keys(propertiesData.parse(fragment('posthogProperties')?.data)),
    ['event', 'person', 'session', 'group:1'],
  );
});

it('runs generated HogQL through the public Text2Sql flow', async () => {
  let metadataCalls = 0;
  const transport: PostHogTransport = {
    async query(request: PostHogQueryRequest): Promise<unknown> {
      if (request.query.kind === 'DatabaseSchemaQuery') {
        return schemaFixture();
      }
      if (request.query.kind === 'HogQLMetadata') {
        metadataCalls++;
        return validMetadata(['events']);
      }
      return { columns: ['signups'], results: [[7]] };
    },
    async listEventDefinitions() {
      return [];
    },
    async listPropertyDefinitions() {
      return [];
    },
  };
  const adapter = new PostHog({ transport, grounding: [schema()] });
  const text2sql = new Text2Sql({ adapters: { analytics: adapter } });

  const { sql } = await toSql({
    input: 'How many events are there?',
    adapter,
    fragments: await text2sql.index({ names: ['analytics'] }),
    model: mockModel('SELECT count() AS signups FROM events'),
  });
  assert.match(sql, /SELECT\s+count\(\) AS signups/i);
  const metadataBeforeRun = metadataCalls;
  assert.deepEqual(await text2sql.run('analytics', sql), {
    rows: [{ signups: 7 }],
    columns: ['signups'],
  });
  assert.equal(metadataCalls - metadataBeforeRun, 1);
});

function schemaFixture() {
  const field = (name: string, type: string, schemaValid = true) => ({
    name,
    hogql_value: name,
    type,
    schema_valid: schemaValid,
  });
  return {
    tables: {
      events: {
        type: 'posthog',
        id: 'events',
        name: 'events',
        row_count: null,
        fields: {
          event: {
            ...field('Event display name', 'string'),
            hogql_value: 'event',
          },
          team_id: field('team_id', 'integer'),
          properties: field('properties', 'json'),
          person: field('person', 'lazy_table'),
          invalid: field('invalid', 'string', false),
        },
      },
      teams: {
        type: 'data_warehouse',
        id: 'teams',
        name: 'teams',
        fields: { id: field('id', 'integer') },
      },
      active_users: {
        type: 'materialized_view',
        id: 'active_users',
        name: 'active_users',
        fields: {
          event: field('event', 'string'),
          team_id: field('team_id', 'integer'),
        },
        query: { query: 'SELECT event FROM events' },
      },
      query_log: {
        type: 'system',
        id: 'query_log',
        name: 'query_log',
        fields: { query: field('query', 'string') },
      },
    },
    joins: [
      {
        source_table_name: 'events',
        source_table_key: 'team_id',
        joining_table_name: 'teams',
        joining_table_key: 'id',
        field_name: 'team',
      },
      {
        source_table_name: 'active_users',
        source_table_key: 'team_id',
        joining_table_name: 'teams',
        joining_table_key: 'id',
        field_name: 'team',
      },
      { source_table_name: 'events' },
    ],
  };
}

function mockModel(sql: string) {
  const response: LanguageModelV4GenerateResult = {
    finishReason: { unified: 'stop', raw: '' },
    usage,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ result: { sql, reasoning: 'test' } }),
      },
    ],
    warnings: [],
  };
  return new MockLanguageModelV4({ doGenerate: response });
}

function jsonErrors(
  handler: (
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<void>,
): RequestListener {
  return (request, response) => {
    void handler(request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: String(error) }));
    });
  };
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks = await Array.fromAsync(request, (chunk: Buffer) =>
    Buffer.from(chunk),
  );
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function json(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
