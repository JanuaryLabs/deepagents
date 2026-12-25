import type { LanguageModelV4GenerateResult } from '@ai-sdk/provider';
import { describe, it } from '@zukhruf/parameterized-test';
import { Sqlite as TestSqlite } from '@zukhruf/testing/sqlite';
import {
  APICallError,
  JSONParseError,
  NoContentGeneratedError,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  TypeValidationError,
} from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert';
import z from 'zod';

import { fragment } from '@deepagents/context';
import { Adapter, SQLValidationError, toSql } from '@deepagents/text2sql';
import { Sqlite, tables } from '@deepagents/text2sql/sqlite';

import { usage } from '../../testing/usage.fixture.ts';

const testSqlite = new TestSqlite();

// The SQLScopeError fields a scope test compares; absent fields read as undefined.
const scopeErrorPayload = z.object({
  error_type: z.unknown().optional(),
  parser_dialect: z.unknown().optional(),
  sql_attempted: z.unknown().optional(),
});

type MockModelResponse =
  | { result: { sql: string; reasoning: string } }
  | { result: { error: string } }
  | { sql: string; reasoning: string };
/** Helper to create a MockLanguageModelV4 that returns a structured response */
function createMockModel(response: MockModelResponse) {
  return new MockLanguageModelV4({
    doGenerate: {
      finishReason: { unified: 'stop', raw: '' },
      usage,
      content: [{ type: 'text', text: JSON.stringify(response) }],
      warnings: [],
    },
  });
}

/** Helper to create a MockLanguageModelV4 that throws an error */
function createThrowingModel(errorFactory: () => Error) {
  return new MockLanguageModelV4({
    doGenerate: async () => {
      throw errorFactory();
    },
  });
}

/** Helper to create a model with sequential responses. */
function createCapturingModel(responses: Array<MockModelResponse | Error>) {
  const model: MockLanguageModelV4 = new MockLanguageModelV4({
    doGenerate: async (): Promise<LanguageModelV4GenerateResult> => {
      const response = responses.at(model.doGenerateCalls.length - 1);
      assert.ok(response, 'Mock model exhausted its configured responses');
      if (Error.isError(response)) {
        throw response;
      }
      return {
        finishReason: { unified: 'stop', raw: '' },
        usage,
        content: [{ type: 'text' as const, text: JSON.stringify(response) }],
        warnings: [],
      };
    },
  });
  return model;
}

class ClickHouseFormatterAdapter extends Adapter {
  override readonly formatterLanguage = 'clickhouse';
  override readonly defaultSchema = undefined;
  override readonly systemSchemas: string[] = [];
  override grounding = [];

  constructor() {
    super({
      async analyze() {
        return null;
      },
    });
  }

  override executeImpl(): unknown[] {
    return [];
  }

  override validateImpl(): undefined {}

  protected override queryRows(): unknown[] {
    return [];
  }

  override quoteIdentifier(name: string): string {
    return `\`${name.replaceAll('`', '``')}\``;
  }

  override escape(value: string): string {
    return value.replaceAll('`', '``');
  }

  override buildSampleRowsQuery(
    tableName: string,
    _columns: string[] | undefined,
    limit: number,
  ): string {
    return `SELECT * FROM ${this.quoteIdentifier(tableName)} LIMIT ${limit}`;
  }
}

describe('toSql', () => {
  it('returns SQL on first attempt success', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => undefined,
    });
    const model = createMockModel({
      result: { sql: 'SELECT 1', reasoning: 'test' },
    });

    // Act
    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
    });

    // Assert
    assert.strictEqual(result.sql, adapter.format('SELECT 1'));
    assert.strictEqual(result.attempts, 1);
    assert.strictEqual(result.errors, undefined);
  });

  it('retries on SQL validation error and passes previousError to model', async () => {
    // Arrange
    const validateResponses = ['syntax error', undefined];
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => validateResponses.shift(),
    });
    const model = createCapturingModel([
      { result: { sql: 'SELECT 1', reasoning: 'test' } },
      { result: { sql: 'SELECT 1', reasoning: 'test' } },
    ]);

    // Act
    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
    });

    // Assert
    assert.strictEqual(result.sql, adapter.format('SELECT 1'));
    assert.strictEqual(result.attempts, 2);
    assert.deepStrictEqual(result.errors, [
      'SQL Validation Error: syntax error',
    ]);

    assert.strictEqual(model.doGenerateCalls.length, 2);
    const secondCallMessages = JSON.stringify(model.doGenerateCalls[1].prompt);
    assert.ok(
      secondCallMessages.includes('syntax error'),
      'Second call should include previous error in prompt',
    );
  });

  it('retries when the generated query references an out-of-scope entity', async () => {
    await using database = await testSqlite.database();
    for (const statement of [
      'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
      'CREATE TABLE secrets (id INTEGER PRIMARY KEY, value TEXT)',
    ])
      database.connection.exec(statement);
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [tables({ filter: ['users'] })],
      validate: () => undefined,
    });
    const model = createCapturingModel([
      { result: { sql: 'SELECT * FROM secrets', reasoning: 'test' } },
      { result: { sql: 'SELECT * FROM users', reasoning: 'test' } },
    ]);

    const result = await toSql({
      input: 'show all users',
      adapter,
      fragments: [],
      model,
    });

    assert.strictEqual(result.sql, adapter.format('SELECT * FROM users'));
    assert.strictEqual(result.attempts, 2);
    assert.ok(
      result.errors?.[0]?.includes('OUT_OF_SCOPE'),
      'scope violations should surface as validation errors',
    );

    assert.strictEqual(model.doGenerateCalls.length, 2);
    const secondCallMessages = JSON.stringify(model.doGenerateCalls[1].prompt);
    assert.ok(
      secondCallMessages.includes('OUT_OF_SCOPE'),
      'retry prompt should include the scope violation payload',
    );
  });

  it('retries on JSON validation error', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => undefined,
    });
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (model.doGenerateCalls.length === 1) {
          throw new APICallError({
            message: 'Failed to validate JSON',
            url: 'https://api.test.com',
            requestBodyValues: {},
            isRetryable: false,
          });
        }
        return {
          finishReason: { unified: 'stop', raw: '' },
          usage,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                result: { sql: 'SELECT 1', reasoning: 'test' },
              }),
            },
          ],
          warnings: [],
        };
      },
    });

    // Act
    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
    });

    // Assert
    assert.strictEqual(result.sql, adapter.format('SELECT 1'));
    assert.strictEqual(result.attempts, 2, '');
    assert.ok(result.errors?.[0]?.includes('Schema validation failed'));
  });

  it('does not retry when model is not found', async () => {
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => undefined,
    });
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new APICallError({
          message:
            'The model `gpt-oss-20b` does not exist or you do not have access to it.',
          url: 'https://api.groq.com/openai/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 404,
          responseBody:
            '{"error":{"message":"The model `gpt-oss-20b` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}}',
          isRetryable: false,
        });
      },
    });

    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 3,
        }),
      (error) => {
        assert.ok(APICallError.isInstance(error));
        assert.ok(
          error.message.includes('does not exist or you do not have access'),
        );
        return true;
      },
    );

    assert.strictEqual(model.doGenerateCalls.length, 1);
  });

  it('throws SQLValidationError when retries exhausted', async () => {
    // Arrange
    const validateResponses = ['error', 'error', 'error'];
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => validateResponses.shift(),
    });
    const model = createMockModel({
      result: { sql: 'SELECT 1', reasoning: 'test' },
    });

    // Act & Assert
    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
        }),
      (error) => SQLValidationError.isInstance(error),
    );
  });

  it('throws SQLValidationError after exhausting custom maxRetries', async () => {
    // Arrange
    const validateResponses = ['error', 'error', 'error', 'error', 'error'];
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => validateResponses.shift(),
    });
    const model = createMockModel({
      result: { sql: 'SELECT 1', reasoning: 'test' },
    });

    // Act & Assert
    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 5,
        }),
      (error) => {
        assert.ok(SQLValidationError.isInstance(error));
        return true;
      },
    );
  });

  it('throws TypeError when maxRetries is 0 (invalid for p-retry)', async () => {
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => 'error',
    });
    const model = createMockModel({
      result: { sql: 'SELECT 1', reasoning: 'test' },
    });

    // Act & Assert
    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 0,
        }),
      (error) => {
        assert.ok(error instanceof TypeError);
        return true;
      },
    );
  });

  it('throws SQLValidationError after single attempt when maxRetries is 1', async () => {
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => 'validation error',
    });
    const model = createMockModel({
      result: { sql: 'SELECT 1', reasoning: 'test' },
    });

    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 1,
        }),
      (error) => {
        assert.ok(SQLValidationError.isInstance(error));
        assert.strictEqual(error.message, 'validation error');
        assert.deepStrictEqual(error.rejection, {
          kind: 'custom',
          message: 'validation error',
        });
        return true;
      },
    );
  });

  it('uses fallback temperature when maxRetries exceeds RETRY_TEMPERATURES length', async () => {
    const validateResponses = ['e1', 'e2', 'e3', 'e4', 'e5', undefined];
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => validateResponses.shift(),
    });

    const model = createCapturingModel([
      { result: { sql: 'SELECT 1', reasoning: 'test' } }, // attempt 1
      { result: { sql: 'SELECT 1', reasoning: 'test' } }, // attempt 2
      { result: { sql: 'SELECT 1', reasoning: 'test' } }, // attempt 3
      { result: { sql: 'SELECT 1', reasoning: 'test' } }, // attempt 4
      { result: { sql: 'SELECT 1', reasoning: 'test' } }, // attempt 5
      { result: { sql: 'SELECT 1', reasoning: 'test' } }, // attempt 6 - succeeds
    ]);

    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
      maxRetries: 6,
    });

    assert.strictEqual(result.sql, adapter.format('SELECT 1'));
    assert.strictEqual(result.attempts, 6);
    assert.strictEqual(result.errors?.length, 5);
    assert.strictEqual(model.doGenerateCalls.length, 6);
    const expectedTemperatures = [0, 0.2, 0.3, 0.3, 0.3, 0.3];

    for (let i = 0; i < model.doGenerateCalls.length; i++) {
      const settings = model.doGenerateCalls[i];
      assert.strictEqual(
        settings.temperature,
        expectedTemperatures[i],
        `Attempt ${i + 1} should use temperature ${expectedTemperatures[i]}`,
      );
    }
  });

  it('handles mixed error types', async () => {
    // Arrange
    const validateResponses = ['SQL error', undefined];
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => validateResponses.shift(),
    });
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (model.doGenerateCalls.length === 1) {
          throw new APICallError({
            message: 'Failed to validate JSON',
            url: 'https://api.test.com',
            requestBodyValues: {},
            isRetryable: false,
          });
        }
        return {
          finishReason: { unified: 'stop', raw: '' },
          usage,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                result: { sql: 'SELECT 1', reasoning: 'test' },
              }),
            },
          ],
          warnings: [],
        };
      },
    });

    // Act
    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
    });

    // Assert
    assert.strictEqual(result.attempts, 3);
    assert.strictEqual(result.errors?.length, 2);
  });

  it('uses best-effort fallback when first response is unanswerable', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
      validate: () => undefined,
    });
    const model = createCapturingModel([
      { result: { error: 'No matching table' } },
      { sql: 'SELECT 1', reasoning: 'best effort fallback' },
    ]);

    // Act
    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
      maxRetries: 3,
    });

    // Assert
    assert.strictEqual(result.sql, adapter.format('SELECT 1'));
    assert.strictEqual(result.attempts, 1);
    assert.strictEqual(model.doGenerateCalls.length, 2);
    assert.strictEqual(
      model.doGenerateCalls.some((call) =>
        JSON.stringify(call.prompt).includes('best_effort_fallback'),
      ),
      true,
    );
  });

  it('throws APICallError on json_validate_failed error', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
    });
    const model = createThrowingModel(
      () =>
        new APICallError({
          message:
            "Failed to validate JSON. Please adjust your prompt. See 'failed_generation' for more details.",
          url: 'https://api.groq.com/openai/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          responseBody:
            '{"error":{"message":"Failed to validate JSON...","type":"invalid_request_error","code":"json_validate_failed"}}',
          isRetryable: false,
        }),
    );

    // Act & Assert
    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 1,
        }),
      (error) => {
        assert.ok(APICallError.isInstance(error));
        assert.ok(error.message.includes('Failed to validate JSON'));
        return true;
      },
    );
  });

  it('throws APICallError on response schema mismatch error', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
    });
    const model = createThrowingModel(
      () =>
        new APICallError({
          message: 'response did not match schema',
          url: 'https://api.groq.com/openai/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        }),
    );

    // Act & Assert
    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 1,
        }),
      (error) => {
        assert.ok(APICallError.isInstance(error));
        assert.ok(error.message.includes('response did not match schema'));
        return true;
      },
    );
  });

  it('rethrows non-JSON-validation errors', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
    });
    const model = createThrowingModel(() => new Error('Network timeout'));

    // Act & Assert
    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
        }),
      /Network timeout/,
    );
  });

  void it.each(
    [
      {
        input: '```sql\nSELECT * FROM users\n```',
        expected: 'SELECT * FROM users',
        name: 'standard sql block',
      },
      {
        input: '```sql\nSELECT 1\n```\ntext\n```sql\nSELECT 2\n```',
        expected: 'SELECT 1',
        name: 'multiple blocks (first extracted)',
      },
      {
        input: 'SELECT `column` FROM `table`',
        expected: 'SELECT `column` FROM `table`',
        name: 'backticks in query (no code block)',
      },
    ],
    ({ input, expected, name }) =>
      it(`extracts SQL from a markdown response: ${name}`, async () => {
        await using database = await testSqlite.database();
        for (const statement of [
          'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
          'CREATE TABLE "table" ("column" TEXT)',
        ])
          database.connection.exec(statement);
        const adapter = new Sqlite({
          execute: (sql) => database.connection.prepare(sql).all(),
          grounding: [tables({ filter: ['users', 'table'] })],
          validate: () => undefined,
        });

        const model = createMockModel({
          result: { sql: input, reasoning: 'test' },
        });
        const result = await toSql({
          input: 'query',
          adapter,
          fragments: [],
          model,
          maxRetries: 1,
        });
        assert.strictEqual(
          result.sql,
          adapter.format(expected),
          `Failed for case: ${name}`,
        );
      }),
  );

  void it.each(
    ['```SQL\nSELECT * FROM users\n```', '```\nSELECT * FROM users\n```'],
    (input) =>
      it(`rejects the markdown response ${JSON.stringify(input)}, which does not extract to valid SQL`, async () => {
        await using database = await testSqlite.database();
        const adapter = new Sqlite({
          execute: (sql) => database.connection.prepare(sql).all(),
          grounding: [],
          validate: () => undefined,
        });

        const model = createMockModel({
          result: { sql: input, reasoning: 'test' },
        });

        await assert.rejects(
          () =>
            toSql({
              input: 'query',
              adapter,
              fragments: [],
              model,
              maxRetries: 1,
            }),
          (error: unknown) => {
            assert.ok(SQLValidationError.isInstance(error));
            assert.strictEqual(error.rejection.kind, 'scope');
            assert.strictEqual(
              error.message,
              JSON.stringify(error.rejection.payload),
            );
            assert.deepStrictEqual(error.rejection.payload, {
              error:
                'SQL scope analysis failed before validation/execution: SQL response was fenced markdown, not executable SQL.',
              error_type: 'SQL_SCOPE_PARSE_ERROR',
              suggestion:
                'Rewrite the query into simpler SQL that can be analyzed safely, or extend parser coverage for this dialect feature.',
              sql_attempted: input,
              parser_dialect: 'sqlite',
              parser_error:
                'SQL response was fenced markdown, not executable SQL.',
            });
            return true;
          },
        );
      }),
  );

  it('does not require a formatter-to-policy mapping for fenced errors', async () => {
    const input = '```SQL\nSELECT * FROM users\n```';
    const model = createMockModel({
      result: { sql: input, reasoning: 'test' },
    });

    await assert.rejects(
      () =>
        toSql({
          input: 'query',
          adapter: new ClickHouseFormatterAdapter(),
          fragments: [],
          model,
          maxRetries: 1,
        }),
      (error: unknown) => {
        assert.ok(SQLValidationError.isInstance(error));
        assert.strictEqual(error.rejection.kind, 'scope');
        const payload = scopeErrorPayload.parse(error.rejection.payload);
        assert.deepStrictEqual(
          {
            error_type: payload.error_type,
            parser_dialect: payload.parser_dialect,
            sql_attempted: payload.sql_attempted,
          },
          {
            error_type: 'SQL_SCOPE_PARSE_ERROR',
            parser_dialect: 'clickhouse',
            sql_attempted: input,
          },
        );
        return true;
      },
    );
  });

  it('returns formatted SQL', async () => {
    // Arrange
    await using database = await testSqlite.database();
    const adapter = new Sqlite({
      execute: (sql) => database.connection.prepare(sql).all(),
      grounding: [],
    });
    const model = createMockModel({
      result: { sql: 'SELECT 1', reasoning: 'test' },
    });

    // Act
    const result = await toSql({
      input: 'query',
      adapter,
      fragments: [],
      model,
      maxRetries: 1,
    });

    // Assert
    assert.strictEqual(result.sql, adapter.format('SELECT 1'));
  });

  describe('previous error injection', () => {
    it('does not include validation_error on first attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(model.doGenerateCalls.length, 1);
      const firstCallMessages = JSON.stringify(model.doGenerateCalls[0].prompt);
      assert.ok(
        !firstCallMessages.includes('validation_error'),
        'First call should not include validation_error block',
      );
    });
  });

  describe('output schema handling', () => {
    it('handles response with reasoning field', async () => {
      await using database = await testSqlite.database();
      database.connection.exec(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
      );
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [tables({ filter: ['users'] })],
        validate: () => undefined,
      });
      const model = createMockModel({
        result: {
          sql: 'SELECT * FROM users',
          reasoning: 'The user wants all columns from the users table',
        },
      });

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT * FROM users'));
      assert.strictEqual(result.attempts, 1);
    });

    it('handles empty sql string in response', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createMockModel({ result: { sql: '', reasoning: 'test' } });

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(result.sql, '');
      assert.strictEqual(result.attempts, 1);
    });
  });

  describe('adapter error handling', () => {
    it('throws SQLValidationError when adapter.validate throws an exception', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => {
          throw new Error('Database connection lost');
        },
      });
      const model = createMockModel({
        result: { sql: 'SELECT 1', reasoning: 'test' },
      });

      await assert.rejects(
        () =>
          toSql({
            input: 'query',
            adapter,
            fragments: [],
            model,
            maxRetries: 1,
          }),
        (error) => {
          assert.ok(SQLValidationError.isInstance(error));
          assert.ok(error.message.includes('Database connection lost'));
          return true;
        },
      );
    });

    it('handles adapter.validate returning undefined', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createMockModel({
        result: { sql: 'SELECT 1', reasoning: 'test' },
      });

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 1);
    });
  });

  describe('input edge cases', () => {
    it('handles empty input string', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createMockModel({
        result: { sql: 'SELECT 1', reasoning: 'test' },
      });

      const result = await toSql({
        input: '',
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 1);
    });

    it('handles input with special characters', async () => {
      await using database = await testSqlite.database();
      database.connection.exec(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)',
      );
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [tables({ filter: ['users'] })],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        { result: { sql: 'SELECT email FROM users', reasoning: 'test' } },
      ]);
      const inputWithSpecialChars =
        "What's the user's email? (test@example.com)";

      const result = await toSql({
        input: inputWithSpecialChars,
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT email FROM users'));
      const promptContent = JSON.stringify(model.doGenerateCalls[0].prompt);
      assert.ok(promptContent.includes("What's the user's email?"));
    });

    it('handles very long input', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createMockModel({
        result: { sql: 'SELECT 1', reasoning: 'test' },
      });
      const longInput = 'a'.repeat(10000);

      const result = await toSql({
        input: longInput,
        adapter,
        fragments: [],
        model,
        maxRetries: 1,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 1);
    });
  });

  describe('concurrency and isolation', () => {
    it('handles concurrent toSql calls independently', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });

      const model1 = createMockModel({
        result: { sql: 'SELECT 1', reasoning: 'test' },
      });
      const model2 = createMockModel({
        result: { sql: 'SELECT 2', reasoning: 'test' },
      });
      const model3 = createMockModel({
        result: { sql: 'SELECT 3', reasoning: 'test' },
      });

      const [result1, result2, result3] = await Promise.all([
        toSql({
          input: 'query 1',
          adapter,
          fragments: [],
          model: model1,
          maxRetries: 1,
        }),
        toSql({
          input: 'query 2',
          adapter,
          fragments: [],
          model: model2,
          maxRetries: 1,
        }),
        toSql({
          input: 'query 3',
          adapter,
          fragments: [],
          model: model3,
          maxRetries: 1,
        }),
      ]);

      assert.strictEqual(result1.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result2.sql, adapter.format('SELECT 2'));
      assert.strictEqual(result3.sql, adapter.format('SELECT 3'));
    });
  });

  describe('retryable AI SDK errors', () => {
    it('retries on JSONParseError and succeeds on next attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        new JSONParseError({
          text: '{ bad json',
          cause: new SyntaxError('Unexpected token'),
        }),
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 2);
      assert.strictEqual(result.errors?.length, 1);
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });

    it('retries on TypeValidationError and succeeds on next attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        new TypeValidationError({
          value: { invalid: true },
          cause: new Error('Expected string, got number'),
        }),
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 2);
      assert.strictEqual(result.errors?.length, 1);
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });

    it('retries on NoObjectGeneratedError and succeeds on next attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        new NoObjectGeneratedError({
          response: {
            id: 'r1',
            timestamp: new Date('2026-01-01T00:00:00.000Z'),
            modelId: 'test',
          },
          usage: {
            inputTokens: 10,
            inputTokenDetails: {
              noCacheTokens: 10,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
            },
            outputTokens: 0,
            outputTokenDetails: {
              textTokens: 0,
              reasoningTokens: 0,
            },
            totalTokens: 10,
          },
          finishReason: 'error',
        }),
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 2);
      assert.strictEqual(result.errors?.length, 1);
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });

    it('retries on NoOutputGeneratedError and succeeds on next attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        new NoOutputGeneratedError(),
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 2);
      assert.strictEqual(result.errors?.length, 1);
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });

    it('retries on NoContentGeneratedError and succeeds on next attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        new NoContentGeneratedError(),
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 2);
      assert.strictEqual(result.errors?.length, 1);
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });
  });

  describe('non-retryable errors', () => {
    it('does not retry on unknown error types and makes only one attempt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        new Error('Unknown internal failure'),
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      await assert.rejects(
        () =>
          toSql({
            input: 'query',
            adapter,
            fragments: [],
            model,
            maxRetries: 3,
          }),
        (error: unknown) => {
          assert.ok(Error.isError(error));
          assert.strictEqual(error.message, 'Unknown internal failure');
          return true;
        },
      );

      assert.strictEqual(model.doGenerateCalls.length, 1);
    });

    it('uses fallback prompt after unanswerable and succeeds without pRetry rerun', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        { result: { error: 'No table matches this question' } },
        { sql: 'SELECT 1', reasoning: 'best effort fallback' },
      ]);

      const result = await toSql({
        input: 'query',
        adapter,
        fragments: [],
        model,
        maxRetries: 3,
      });

      assert.strictEqual(result.sql, adapter.format('SELECT 1'));
      assert.strictEqual(result.attempts, 1);
      assert.strictEqual(model.doGenerateCalls.length, 2);
    });
  });

  describe('prompt assembly', () => {
    it('includes schema fragments in model prompt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      await toSql({
        input: 'query',
        adapter,
        fragments: [
          fragment('db_schema', 'CREATE TABLE orders (id INT, total DECIMAL)'),
        ],
        model,
      });

      const promptContent = JSON.stringify(model.doGenerateCalls[0].prompt);
      assert.ok(
        promptContent.includes('CREATE TABLE orders'),
        'Prompt should contain schema fragment content',
      );
    });

    it('includes instruction fragments in model prompt', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
        validate: () => undefined,
      });
      const model = createCapturingModel([
        { result: { sql: 'SELECT 1', reasoning: 'test' } },
      ]);

      await toSql({
        input: 'query',
        adapter,
        fragments: [fragment('rule', 'Always use LIMIT 10')],
        model,
      });

      const promptContent = JSON.stringify(model.doGenerateCalls[0].prompt);
      assert.ok(
        promptContent.includes('Always use LIMIT 10'),
        'Prompt should contain instruction fragment content',
      );
    });
  });

  describe('format', () => {
    it('pretty-prints SQL with line breaks and indentation', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
      });
      const formatted = adapter.format(
        'SELECT id, name FROM users WHERE active = 1',
      );
      assert.ok(
        formatted.includes('\n'),
        'formatted SQL should contain line breaks',
      );
      assert.ok(
        formatted.includes('SELECT'),
        'formatted SQL should contain SELECT keyword',
      );
      assert.ok(
        formatted.includes('users'),
        'formatted SQL should preserve table name',
      );
    });

    it('returns original on unparseable input', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
      });
      const garbage = '{{not sql at all}}';
      assert.strictEqual(adapter.format(garbage), garbage);
    });

    it('handles empty string', async () => {
      await using database = await testSqlite.database();
      const adapter = new Sqlite({
        execute: (sql) => database.connection.prepare(sql).all(),
        grounding: [],
      });
      assert.strictEqual(adapter.format(''), '');
    });
  });
});
