import {
  Adapter,
  type ExecuteFunction,
  type GroundingFn,
  type SqlPolicyOption,
  type ValidateFunction,
} from '../adapter.ts';
import { hasExecute } from '../has-execute.ts';
import { ClickHouseSqlPolicyAnalyzer } from './clickhouse.sql-policy.ts';

export interface ClickHouseAdapterOptions extends SqlPolicyOption {
  execute: ExecuteFunction;
  validate: ValidateFunction;
  grounding?: GroundingFn[];
  defaultDatabase?: string;
}

export class ClickHouse extends Adapter {
  readonly #options: ClickHouseAdapterOptions;

  override readonly grounding: GroundingFn[];
  override readonly defaultSchema: string | undefined;
  override readonly systemSchemas = [
    'system',
    'information_schema',
    'INFORMATION_SCHEMA',
  ];
  override readonly formatterLanguage = 'clickhouse';

  constructor(options: ClickHouseAdapterOptions) {
    if (!hasExecute(options)) {
      throw new Error('ClickHouse adapter requires an execute(sql) function.');
    }
    if (typeof options.validate !== 'function') {
      throw new Error('ClickHouse adapter requires a validate(sql) function.');
    }

    super(options.policy ?? new ClickHouseSqlPolicyAnalyzer(options.execute));
    this.#options = options;
    this.grounding = options.grounding ?? [];
    this.defaultSchema = options.defaultDatabase;
  }

  override async executeImpl(sql: string): Promise<unknown[]> {
    return this.rowsFrom(await this.#options.execute(sql), ['data', 'rows']);
  }

  override async validateImpl(sql: string): Promise<string | undefined> {
    return this.#options.validate(sql);
  }

  override formatValidationError(sql: string, error: unknown) {
    return {
      error: Error.isError(error) ? error.message : String(error),
      error_type: 'CLICKHOUSE_ERROR',
      suggestion:
        'Review the ClickHouse syntax and verify referenced databases, tables, columns, and functions.',
      sql_attempted: sql,
    };
  }

  protected override async queryRows(sql: string): Promise<unknown[]> {
    return this.rowsFrom(await this.#options.execute(sql), ['data', 'rows']);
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
    const relation = schema
      ? `${this.quoteIdentifier(schema)}.${this.quoteIdentifier(table)}`
      : this.quoteIdentifier(table);
    const projection =
      columns?.length !== undefined && columns.length !== 0
        ? columns.map((column) => this.quoteIdentifier(column)).join(', ')
        : '*';
    return `SELECT ${projection} FROM ${relation} LIMIT ${limit}`;
  }
}
