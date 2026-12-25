import {
  Adapter,
  type ExecuteFunction,
  type GroundingFn,
  type SqlPolicyOption,
  type ValidateFunction,
} from '../adapter.ts';
import { hasExecute } from '../has-execute.ts';
import { policy } from './bigquery.sql-policy.ts';

export type BigQueryAdapterOptions = SqlPolicyOption & {
  execute: ExecuteFunction;
  /**
   * SQL validation is required for BigQuery.
   * Recommended implementation: BigQuery dry-run.
   */
  validate: ValidateFunction;
  grounding: GroundingFn[];
  /**
   * Datasets to introspect (scopes all metadata discovery).
   */
  datasets: string[];
  /**
   * Optional projectId used to qualify INFORMATION_SCHEMA references.
   * If omitted, the provided `execute()` implementation must supply a default project context.
   */
  projectId?: string;
};

function formatBigQueryError(sql: string, error: unknown) {
  const errorMessage = Error.isError(error)
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null
        ? 'message' in error && typeof error.message === 'string'
          ? error.message
          : JSON.stringify(error)
        : 'Unknown error occurred';

  return {
    error: errorMessage,
    error_type: 'BIGQUERY_ERROR',
    suggestion:
      'Validate the query (dry-run) and review table/dataset names, nested field paths, and parameter bindings.',
    sql_attempted: sql,
  };
}

export class BigQuery extends Adapter {
  #options: BigQueryAdapterOptions;
  #datasetSet: Set<string>;

  override readonly grounding: GroundingFn[];
  override readonly defaultSchema: string | undefined;
  override readonly systemSchemas: string[] = [];
  override readonly formatterLanguage = 'bigquery';

  constructor(options: BigQueryAdapterOptions) {
    if (!hasExecute(options)) {
      throw new Error('BigQuery adapter requires an execute(sql) function.');
    }
    super(options.policy ?? policy());
    if (typeof options.validate !== 'function') {
      throw new Error(
        'BigQuery adapter requires a validate(sql) function. Provide a BigQuery dry-run validator (recommended) so generated SQL can be validated before execution.',
      );
    }

    const unchecked: Partial<BigQueryAdapterOptions> = options;
    const datasets = (unchecked.datasets ?? [])
      .map((d) => d.trim())
      .filter(Boolean);
    if (datasets.length === 0) {
      throw new Error(
        "BigQuery adapter requires a non-empty datasets list (e.g. datasets: ['analytics']). This scopes all introspection.",
      );
    }

    this.#options = { ...options, datasets };
    this.#datasetSet = new Set(datasets);
    this.grounding = options.grounding;
    this.defaultSchema = datasets.length === 1 ? datasets[0] : undefined;
  }

  get datasets(): readonly string[] {
    return this.#options.datasets;
  }

  get projectId(): string | undefined {
    return this.#options.projectId;
  }

  isDatasetAllowed(dataset: string): boolean {
    return this.#datasetSet.has(dataset);
  }

  /**
   * Build a fully-qualified BigQuery INFORMATION_SCHEMA view reference.
   * Uses standard BigQuery backtick quoting on the full path.
   */
  infoSchemaView(dataset: string, viewName: string): string {
    const projectPrefix =
      this.projectId !== undefined && this.projectId !== ''
        ? `${this.projectId}.`
        : '';
    return `\`${projectPrefix}${dataset}.INFORMATION_SCHEMA.${viewName}\``;
  }

  override async executeImpl(sql: string): Promise<unknown> {
    return this.#options.execute(sql);
  }

  override async validateImpl(sql: string): Promise<string | undefined> {
    return this.#options.validate(sql);
  }

  override formatValidationError(sql: string, error: unknown) {
    return formatBigQueryError(this.format(sql), error);
  }

  protected override async queryRows(sql: string): Promise<unknown[]> {
    return this.rowsFrom(await this.#options.execute(sql), ['rows']);
  }

  override quoteIdentifier(name: string): string {
    // BigQuery uses backticks. Quote each segment so dotted paths work for both
    // dataset.table qualification and nested field paths (e.g. user.address.city).
    return name
      .split('.')
      .map((part) => `\`${part.replace(/`/g, '``')}\``)
      .join('.');
  }

  override escape(value: string): string {
    return value.replace(/`/g, '``');
  }

  override buildSampleRowsQuery(
    tableName: string,
    columns: string[] | undefined,
    limit: number,
  ): string {
    const qualifiedTableName = this.#qualifyTableName(tableName);
    const tableIdentifier = this.quoteIdentifier(qualifiedTableName);
    const columnList =
      columns?.length !== undefined && columns.length !== 0
        ? columns
            .map((c) => (c === '*' ? '*' : this.quoteIdentifier(c)))
            .join(', ')
        : '*';

    return `SELECT ${columnList} FROM ${tableIdentifier} LIMIT ${limit}`;
  }

  #qualifyTableName(tableName: string): string {
    if (this.projectId === undefined || this.projectId === '') {
      return tableName;
    }
    // If already qualified as project.dataset.table, keep as-is.
    if (tableName.split('.').length >= 3) {
      return tableName;
    }
    return `${this.projectId}.${tableName}`;
  }
}
