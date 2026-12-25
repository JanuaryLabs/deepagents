import {
  Adapter,
  type ExecuteFunction,
  type GroundingFn,
  type SqlPolicyOption,
  type ValidateFunction,
} from '../adapter.ts';
import { hasExecute } from '../has-execute.ts';
import { textPolicy } from './sqlserver.sql-policy.ts';

export type SqlServerAdapterOptions = SqlPolicyOption & {
  execute: ExecuteFunction;
  validate?: ValidateFunction;
  grounding: GroundingFn[];
  schemas?: string[];
};

const SQL_SERVER_ERROR_MAP: Record<string, { type: string; hint: string }> = {
  '208': {
    type: 'MISSING_TABLE',
    hint: 'Check that the table exists and include the schema prefix (e.g., dbo.TableName).',
  },
  '207': {
    type: 'INVALID_COLUMN',
    hint: 'Verify the column exists on the table and that any aliases are referenced correctly.',
  },
  '156': {
    type: 'SYNTAX_ERROR',
    hint: 'There is a SQL syntax error. Review keywords, punctuation, and clauses such as GROUP BY.',
  },
  '4104': {
    type: 'INVALID_COLUMN',
    hint: 'A column reference could not be bound. If the table is aliased (e.g. FROM dbo.users AS users), use the alias for columns (users.id), not the schema-qualified name (dbo.users.id).',
  },
  '1934': {
    type: 'CONSTRAINT_ERROR',
    hint: 'The query violates a constraint. Re-check join logic and filtering.',
  },
};

function getErrorCode(error: unknown) {
  if (
    typeof error === 'object' &&
    error !== null &&
    'number' in error &&
    typeof error.number === 'number'
  ) {
    return String(error.number);
  }

  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }

  return null;
}

export function formatSqlServerError(sql: string, error: unknown) {
  const errorMessage = Error.isError(error)
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Unknown error occurred';

  const code = getErrorCode(error);
  const metadata =
    code !== null && code !== '' ? SQL_SERVER_ERROR_MAP[code] : undefined;

  if (metadata) {
    return {
      error: errorMessage,
      error_type: metadata.type,
      suggestion: metadata.hint,
      sql_attempted: sql,
    };
  }

  return {
    error: errorMessage,
    error_type: 'UNKNOWN_ERROR',
    suggestion: 'Review the query and try again',
    sql_attempted: sql,
  };
}

export class SqlServer extends Adapter {
  #options: SqlServerAdapterOptions;
  override readonly grounding: GroundingFn[];
  override readonly defaultSchema = 'dbo';
  override readonly systemSchemas = ['INFORMATION_SCHEMA', 'sys'];
  override readonly formatterLanguage = 'transactsql';

  constructor(options: SqlServerAdapterOptions) {
    if (!hasExecute(options)) {
      throw new Error('SqlServer adapter requires an execute function.');
    }
    super(options.policy ?? textPolicy());
    this.#options = {
      ...options,
      schemas:
        options.schemas?.length !== undefined && options.schemas.length !== 0
          ? options.schemas
          : undefined,
    };
    this.grounding = options.grounding;
  }

  override async executeImpl(sql: string): Promise<unknown> {
    return this.#options.execute(sql);
  }

  override async validateImpl(sql: string): Promise<string | undefined> {
    const validator: ValidateFunction =
      this.#options.validate ??
      (async (text: string) => {
        await this.#options.execute(
          `SET PARSEONLY ON; ${text}; SET PARSEONLY OFF;`,
        );
        return undefined;
      });

    return validator(sql);
  }

  override formatValidationError(sql: string, error: unknown) {
    return formatSqlServerError(sql, error);
  }

  override quoteIdentifier(name: string): string {
    return `[${name.replace(/\]/g, ']]')}]`;
  }

  override escape(value: string): string {
    return value.replace(/\]/g, ']]');
  }

  override buildSampleRowsQuery(
    tableName: string,
    columns: string[] | undefined,
    limit: number,
  ): string {
    const { schema, table } = this.parseTableName(tableName);
    const tableIdentifier = `${this.quoteIdentifier(schema)}.${this.quoteIdentifier(table)}`;
    const columnList =
      columns?.length !== undefined && columns.length !== 0
        ? columns.map((c) => this.quoteIdentifier(c)).join(', ')
        : '*';
    return `SELECT TOP ${limit} ${columnList} FROM ${tableIdentifier}`;
  }

  /**
   * The schemas introspection is limited to; table and view discovery use
   * them unless a grounding lists its own.
   */
  get schemas(): string[] | undefined {
    return this.#options.schemas;
  }

  protected override async queryRows(sql: string): Promise<unknown[]> {
    return this.rowsFrom(await this.#options.execute(sql), [
      'rows',
      'recordset',
      'recordsets.0',
    ]);
  }
}
