import {
  Adapter,
  type ExecuteFunction,
  type GroundingFn,
  type SqlPolicyOption,
  type ValidateFunction,
} from '../adapter.ts';
import { hasExecute } from '../has-execute.ts';
import { policy } from './sqlite.sql-policy.ts';

const SQL_ERROR_MAP: Array<{
  pattern: RegExp;
  type: string;
  hint: string;
}> = [
  {
    pattern: /^no such table: .+$/,
    type: 'MISSING_TABLE',
    hint: 'Check the database schema for the correct table name. The table you referenced does not exist.',
  },
  {
    pattern: /^no such column: .+$/,
    type: 'INVALID_COLUMN',
    hint: 'Check the table schema for correct column names. The column may not exist or is ambiguous (exists in multiple joined tables).',
  },
  {
    pattern: /^ambiguous column name: .+$/,
    type: 'INVALID_COLUMN',
    hint: 'Check the table schema for correct column names. The column may not exist or is ambiguous (exists in multiple joined tables).',
  },
  {
    pattern: /^near ".+": syntax error$/,
    type: 'SYNTAX_ERROR',
    hint: 'There is a SQL syntax error. Review the query structure, keywords, and punctuation.',
  },
  {
    pattern: /^no tables specified$/,
    type: 'SYNTAX_ERROR',
    hint: 'There is a SQL syntax error. Review the query structure, keywords, and punctuation.',
  },
  {
    pattern: /^attempt to write a readonly database$/,
    type: 'CONSTRAINT_ERROR',
    hint: 'A database constraint was violated. This should not happen with read-only queries.',
  },
];

export type SqliteAdapterOptions = SqlPolicyOption & {
  execute: ExecuteFunction;
  validate?: ValidateFunction;
  grounding: GroundingFn[];
};

export function formatError(sql: string, error: unknown) {
  const errorMessage = Error.isError(error)
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Unknown error occurred';
  const errorInfo = SQL_ERROR_MAP.find((it) => it.pattern.test(errorMessage));

  if (!errorInfo) {
    return {
      error: errorMessage,
      error_type: 'UNKNOWN_ERROR',
      suggestion: 'Review the query and try again',
      sql_attempted: sql,
    };
  }

  return {
    error: errorMessage,
    error_type: errorInfo.type,
    suggestion: errorInfo.hint,
    sql_attempted: sql,
  };
}

export class Sqlite extends Adapter {
  #options: SqliteAdapterOptions;
  override readonly grounding: GroundingFn[];
  override readonly defaultSchema = undefined;
  override readonly systemSchemas: string[] = [];
  override readonly formatterLanguage = 'sqlite';

  constructor(options: SqliteAdapterOptions) {
    if (!hasExecute(options)) {
      throw new Error('Sqlite adapter requires an execute function.');
    }
    super(options.policy ?? policy());
    this.#options = options;
    this.grounding = options.grounding;
  }

  override async executeImpl(sql: string): Promise<unknown> {
    return this.#options.execute(sql);
  }

  override async validateImpl(sql: string): Promise<string | undefined> {
    const validator: ValidateFunction =
      this.#options.validate ??
      (async (text: string) => {
        await this.#options.execute(`EXPLAIN ${text}`);
        return undefined;
      });

    return validator(sql);
  }

  override formatValidationError(sql: string, error: unknown) {
    return formatError(sql, error);
  }

  protected override async queryRows(sql: string): Promise<unknown[]> {
    return this.rowsFrom(await this.#options.execute(sql), ['rows']);
  }

  override quoteIdentifier(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
  }

  override escape(value: string): string {
    return value.replace(/"/g, '""');
  }

  override buildSampleRowsQuery(
    tableName: string,
    columns: string[] | undefined,
    limit: number,
  ): string {
    const columnList =
      columns?.length !== undefined && columns.length !== 0
        ? columns.map((c) => this.quoteIdentifier(c)).join(', ')
        : '*';
    return `SELECT ${columnList} FROM ${this.quoteIdentifier(tableName)} LIMIT ${limit}`;
  }
}
