import {
  Adapter,
  type ExecuteFunction,
  type GroundingFn,
  type SqlPolicyOption,
  type ValidateFunction,
} from '../adapter.ts';
import { hasExecute } from '../has-execute.ts';
import { policy } from './mysql.sql-policy.ts';

export type MysqlAdapterOptions = SqlPolicyOption & {
  execute: ExecuteFunction;
  validate?: ValidateFunction;
  grounding: GroundingFn[];
  /** Database names to include (defaults to excluding system databases) */
  databases?: string[];
};

const MYSQL_ERROR_MAP: Record<
  string,
  { type: string; hint: string } | undefined
> = {
  '1146': {
    type: 'MISSING_TABLE',
    hint: 'Check the database for the correct table name. Include the database prefix if necessary.',
  },
  '1054': {
    type: 'INVALID_COLUMN',
    hint: 'Verify the column exists on the referenced table and use table aliases to disambiguate.',
  },
  '1064': {
    type: 'SYNTAX_ERROR',
    hint: 'There is a SQL syntax error. Review keywords, punctuation, and the overall query shape.',
  },
  '1630': {
    type: 'INVALID_FUNCTION',
    hint: 'The function does not exist or the arguments are invalid.',
  },
  '1305': {
    type: 'INVALID_FUNCTION',
    hint: 'The function or procedure you used is not recognized. Confirm its name and argument types.',
  },
  '1109': {
    type: 'MISSING_TABLE',
    hint: 'Unknown table in the query. Verify table name and database.',
  },
  '1051': {
    type: 'MISSING_TABLE',
    hint: 'Unknown table. Check if the table exists in the current database.',
  },
};

function isMysqlError(
  error: unknown,
): error is { errno?: number; code?: string; message?: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    ('errno' in error || 'code' in error)
  );
}

export function formatMysqlError(sql: string, error: unknown) {
  const errorMessage = Error.isError(error)
    ? error.message
    : typeof error === 'string'
      ? error
      : 'Unknown error occurred';

  if (isMysqlError(error)) {
    const errorCode = error.errno?.toString() ?? error.code ?? '';
    const metadata = MYSQL_ERROR_MAP[errorCode];
    if (metadata) {
      return {
        error: errorMessage,
        error_type: metadata.type,
        suggestion: metadata.hint,
        sql_attempted: sql,
      };
    }
  }

  return {
    error: errorMessage,
    error_type: 'UNKNOWN_ERROR',
    suggestion: 'Review the query and try again',
    sql_attempted: sql,
  };
}

export class Mysql extends Adapter {
  #options: MysqlAdapterOptions;
  override readonly grounding: GroundingFn[];
  override readonly defaultSchema: string | undefined = undefined;
  override readonly formatterLanguage = 'mysql';
  override readonly systemSchemas = [
    'mysql',
    'information_schema',
    'performance_schema',
    'sys',
  ];

  constructor(options: MysqlAdapterOptions) {
    if (!hasExecute(options)) {
      throw new Error('Mysql adapter requires an execute function.');
    }
    super(options.policy ?? policy());
    this.#options = {
      ...options,
      databases:
        options.databases?.length !== undefined &&
        options.databases.length !== 0
          ? options.databases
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
        await this.#options.execute(`EXPLAIN ${text}`);
        return undefined;
      });

    return validator(sql);
  }

  override formatValidationError(sql: string, error: unknown) {
    return formatMysqlError(sql, error);
  }

  override quoteIdentifier(name: string): string {
    return `\`${name.replace(/`/g, '``')}\``;
  }

  override escape(value: string): string {
    return value.replace(/`/g, '``');
  }

  override buildSampleRowsQuery(
    tableName: string,
    columns: string[] | undefined,
    limit: number,
  ): string {
    const { schema, table } = this.parseTableName(tableName);
    const tableIdentifier = schema
      ? `${this.quoteIdentifier(schema)}.${this.quoteIdentifier(table)}`
      : this.quoteIdentifier(table);
    const columnList =
      columns?.length !== undefined && columns.length !== 0
        ? columns.map((c) => this.quoteIdentifier(c)).join(', ')
        : '*';
    return `SELECT ${columnList} FROM ${tableIdentifier} LIMIT ${limit}`;
  }

  /**
   * Get the configured databases filter.
   */
  get databases(): string[] | undefined {
    return this.#options.databases;
  }

  protected override async queryRows(sql: string): Promise<unknown[]> {
    const result: unknown = await this.#options.execute(sql);

    // mysql2 returns [rows, fields]; the rows are its first element.
    if (Array.isArray(result)) {
      const parts: unknown[] = result;
      const [rows, fields] = parts;
      if (
        Array.isArray(rows) &&
        (parts.length === 1 ||
          (parts.length === 2 && !Array.isArray(firstElement(fields))))
      ) {
        return this.rowsFrom(rows, []);
      }
    }

    return this.rowsFrom(result, ['rows']);
  }
}

function firstElement(value: unknown): unknown {
  return typeof value === 'object' && value !== null
    ? Reflect.get(value, 0)
    : undefined;
}

// Re-export as Mariadb for convenience
export { Mysql as Mariadb };
