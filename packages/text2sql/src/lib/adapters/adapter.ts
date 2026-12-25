import pMemoize from 'p-memoize';
import { type SqlLanguage, format as formatSql } from 'sql-formatter';
import { z } from 'zod';

import type { ContextFragment, FragmentObject } from '@deepagents/context';

import { SQLReadOnlyError, SQLScopeError } from '../agents/exceptions.ts';
import {
  column,
  constraint,
  dialectInfo,
  index,
  relationship,
  table,
  view,
} from '../fragments/schema.ts';
import type { AbstractGrounding } from './groundings/abstract.grounding.ts';
import {
  type GroundingContext,
  createGroundingContext,
} from './groundings/context.ts';
import type { View } from './groundings/view.grounding.ts';
import {
  type SqlPolicyAnalyzer,
  type SqlPolicyViolation,
} from './sql-policy.ts';
import {
  type SQLDatabaseErrorPayload,
  type SqlCustomRejection,
  type SqlDatabaseRejection,
  type SqlRejection,
} from './sql-rejection.ts';

export {
  type SqlPolicyAnalyzer,
  type SqlPolicyContext,
  type SqlPolicyViolation,
} from './sql-policy.ts';
export {
  type SQLDatabaseErrorPayload,
  type SqlCustomRejection,
  type SqlDatabaseRejection,
  type SqlRejection,
  rejectionMessage,
  rejectionText,
} from './sql-rejection.ts';

/**
 * Filter type for view/table names.
 * - string[]: explicit list of view names
 * - RegExp: pattern to match view names
 * - function: predicate to filter view names
 */
export type Filter = string[] | RegExp | ((viewName: string) => boolean);

export interface Table {
  name: string;
  schema?: string;
  rawName?: string;
  columns: {
    name: string;
    type: string;
    kind?: 'LowCardinality' | 'Enum';
    values?: string[];
    isIndexed?: boolean;
    stats?: ColumnStats;
  }[];
  rowCount?: number;
  sizeHint?: 'tiny' | 'small' | 'medium' | 'large' | 'huge';
  indexes?: TableIndex[];
  constraints?: TableConstraint[];
}

export interface TableIndex {
  name: string;
  columns: string[];
  unique?: boolean;
  type?: string;
}

export interface TableConstraint {
  name: string;
  type:
    'CHECK' | 'UNIQUE' | 'NOT_NULL' | 'DEFAULT' | 'PRIMARY_KEY' | 'FOREIGN_KEY';
  columns?: string[];
  definition?: string;
  defaultValue?: string;
  referencedTable?: string;
  referencedColumns?: string[];
}

export interface ColumnStats {
  min?: string;
  max?: string;
  nullFraction?: number;
  nDistinct?: number;
  correlation?: number;
}

export type Relationship = {
  table: string;
  from: string[];
  referenced_table: string;
  to: string[];
};

export type TablesFilter = string[] | RegExp;

export interface Introspection {
  tables: Table[];
  relationships: Relationship[];
}

export interface AdapterInfo {
  dialect: string;
  version?: string;
  database?: string;
  details?: FragmentObject;
}

export type AdapterInfoProvider =
  AdapterInfo | (() => Promise<AdapterInfo> | AdapterInfo);

export type IntrospectionPhase =
  | 'info'
  | 'tables'
  | 'views'
  | 'row_counts'
  | 'constraints'
  | 'indexes'
  | 'column_stats'
  | 'column_values'
  | 'low_cardinality'
  | 'relationships'
  | 'definitions';

export type IntrospectionProgressType =
  'phase:start' | 'phase:progress' | 'phase:end';

export interface IntrospectionProgress {
  type: IntrospectionProgressType;
  phase: IntrospectionPhase;
  message: string;
  table?: string;
  current?: number;
  total?: number;
  timestampMs?: number;
}

export type OnProgress = (progress: IntrospectionProgress) => void;

export type GroundingFn = (adapter: Adapter) => AbstractGrounding;

/**
 * Builds a grounding factory for a grounding that needs a concrete adapter's
 * API (BigQuery datasets, DuckDB namespaces, ...). Given any other adapter,
 * the factory throws.
 */
export function groundingFor<A extends Adapter>(
  adapterType: abstract new (...args: never[]) => A,
  create: (adapter: A) => AbstractGrounding,
): GroundingFn {
  return (adapter) => {
    if (!(adapter instanceof adapterType)) {
      throw new Error(
        `A ${adapterType.name} grounding needs a ${adapterType.name} adapter, not ${adapter.constructor.name}.`,
      );
    }
    return create(adapter);
  };
}

export type ExecuteFunction = (sql: string) => unknown;

/** The option of every adapter that replaces its default SQL policy. */
export interface SqlPolicyOption {
  /**
   * Decides whether SQL may reach validate() and execute(). Each adapter
   * checks with its own dialect's policy when this is not given.
   */
  policy?: SqlPolicyAnalyzer;
}
export type ValidateFunction = (
  sql: string,
) => Promise<string | undefined> | string | undefined;

export abstract class Adapter {
  readonly #policyAnalyzer: SqlPolicyAnalyzer;

  /**
   * Injects the strategy that guards validate() and execute().
   */
  protected constructor(policyAnalyzer: SqlPolicyAnalyzer) {
    this.#policyAnalyzer = policyAnalyzer;
  }

  abstract grounding: GroundingFn[];

  abstract readonly formatterLanguage: SqlLanguage;

  /**
   * Default schema name for this database.
   * PostgreSQL: 'public', SQL Server: 'dbo', SQLite: undefined
   */
  abstract readonly defaultSchema: string | undefined;

  /**
   * System schemas to exclude from introspection by default.
   */
  abstract readonly systemSchemas: string[];

  /**
   * Introspect the database schema and return context fragments.
   *
   * Executes all configured groundings to populate the context, then
   * generates fragments from the complete context data.
   *
   * @param ctx - Optional grounding context for sharing state between groundings
   * @returns Array of context fragments representing the database schema
   */
  async introspect(ctx = createGroundingContext()): Promise<ContextFragment[]> {
    // Phase 1: All groundings populate ctx
    for (const fn of this.grounding) {
      const grounding = fn(this);
      if (grounding.phase) {
        ctx.onProgress({
          type: 'phase:start',
          phase: grounding.phase,
          message: `Starting ${grounding.name} introspection...`,
        });
      }
      try {
        await grounding.execute(ctx);
      } finally {
        if (grounding.phase) {
          ctx.onProgress({
            type: 'phase:end',
            phase: grounding.phase,
            message: `Finished ${grounding.name} introspection.`,
          });
        }
      }
    }

    // Phase 2: Generate fragments from complete ctx
    return this.#toSchemaFragments(ctx);
  }

  /**
   * Resolve the allowed entity names (tables + views) from grounding config.
   * Asks each grounding to contribute its entities; annotators contribute
   * nothing, so their metadata scans are skipped.
   * Results are NOT cached — call once and store the result.
   */
  async resolveAllowedEntities(): Promise<string[]> {
    const ctx = createGroundingContext();
    for (const fn of this.grounding) {
      await fn(this).contributeEntities(ctx);
    }
    return [...ctx.tables.map((t) => t.name), ...ctx.views.map((v) => v.name)];
  }

  /**
   * Convert complete grounding context to schema fragments.
   * Called after all groundings have populated ctx with data.
   */
  #toSchemaFragments(ctx: GroundingContext): ContextFragment[] {
    const fragments: ContextFragment[] = [];

    // Dialect info
    if (ctx.info) {
      fragments.push(
        dialectInfo({
          dialect: ctx.info.dialect,
          version: ctx.info.version,
          database: ctx.info.database,
          details: ctx.info.details,
        }),
      );
    }

    // Tables (with all annotations now included)
    for (const t of ctx.tables) {
      fragments.push(this.#tableToFragment(t));
    }

    // Views
    for (const v of ctx.views) {
      fragments.push(this.#viewToFragment(v));
    }

    // Relationships — filter out FK columns that were removed by column restriction
    const tableMap = new Map(ctx.tables.map((t) => [t.name, t]));
    const tableColumnSets = new Map(
      ctx.tables.map((t) => [t.name, new Set(t.columns.map((c) => c.name))]),
    );
    for (const rel of ctx.relationships) {
      const sourceColumns = tableColumnSets.get(rel.table);
      const targetColumns = tableColumnSets.get(rel.referenced_table);
      if (
        sourceColumns &&
        rel.from.some((column) => !sourceColumns.has(column))
      ) {
        continue;
      }
      if (
        targetColumns &&
        rel.to.some((column) => !targetColumns.has(column))
      ) {
        continue;
      }

      const sourceTable = tableMap.get(rel.table);
      const targetTable = tableMap.get(rel.referenced_table);
      fragments.push(
        this.#relationshipToFragment(rel, sourceTable, targetTable),
      );
    }

    fragments.push(...(ctx.fragments ?? []));

    return fragments;
  }

  /**
   * Convert a Table to a table fragment with nested column, index, and constraint fragments.
   */
  #tableToFragment(t: Table): ContextFragment {
    // Build constraint lookup maps for column-level annotations
    const pkConstraint = t.constraints?.find((c) => c.type === 'PRIMARY_KEY');
    const pkColumns = new Set(pkConstraint?.columns ?? []);

    const notNullColumns = new Set(
      t.constraints
        ?.filter((c) => c.type === 'NOT_NULL')
        .flatMap((c) => c.columns ?? []) ?? [],
    );

    const defaultByColumn = new Map<string, string>();
    for (const c of t.constraints?.filter((c) => c.type === 'DEFAULT') ?? []) {
      for (const col of c.columns ?? []) {
        if (c.defaultValue != null) {
          defaultByColumn.set(col, c.defaultValue);
        }
      }
    }

    // Single-column UNIQUE constraints
    const uniqueColumns = new Set(
      t.constraints
        ?.filter((c) => c.type === 'UNIQUE' && c.columns?.length === 1)
        .flatMap((c) => c.columns ?? []) ?? [],
    );

    // Foreign key lookup: column -> referenced table.column
    const fkByColumn = new Map<string, string>();
    for (const c of t.constraints?.filter((c) => c.type === 'FOREIGN_KEY') ??
      []) {
      const cols = c.columns ?? [];
      const refCols = c.referencedColumns ?? [];
      for (let i = 0; i < cols.length; i++) {
        const refCol = refCols.at(i) ?? refCols.at(0) ?? cols[i];
        fkByColumn.set(cols[i], `${String(c.referencedTable)}.${refCol}`);
      }
    }

    // Build column fragments
    const columnFragments = t.columns.map((col) =>
      column({
        name: col.name,
        type: col.type,
        pk: pkColumns.has(col.name) || undefined,
        fk: fkByColumn.get(col.name),
        unique: uniqueColumns.has(col.name) || undefined,
        notNull: notNullColumns.has(col.name) || undefined,
        default: defaultByColumn.get(col.name),
        indexed: col.isIndexed === true || undefined,
        values: col.values,
        stats: col.stats,
      }),
    );

    // Set of present column names for cascade-cleaning indexes/constraints
    const presentColumns = new Set(t.columns.map((c) => c.name));

    // Build index fragments
    const indexFragments = (t.indexes ?? [])
      .filter((idx) =>
        idx.columns.every((column) => presentColumns.has(column)),
      )
      .map((idx) =>
        index({
          name: idx.name,
          columns: idx.columns,
          unique: idx.unique,
          type: idx.type,
        }),
      );

    // Build constraint fragments for multi-column UNIQUE and CHECK constraints
    const constraintFragments = (t.constraints ?? [])
      .filter(
        (c) =>
          c.type === 'CHECK' ||
          (c.type === 'UNIQUE' && (c.columns?.length ?? 0) > 1),
      )
      .filter(
        (c) =>
          c.columns?.length === undefined ||
          c.columns.length === 0 ||
          c.columns.every((column) => presentColumns.has(column)),
      )
      .map((c) =>
        constraint({
          name: c.name,
          type: c.type,
          columns: c.columns,
          definition: c.definition,
        }),
      );

    return table({
      name: t.name,
      schema: t.schema,
      rowCount: t.rowCount,
      sizeHint: t.sizeHint,
      columns: columnFragments,
      indexes: indexFragments.length > 0 ? indexFragments : undefined,
      constraints:
        constraintFragments.length > 0 ? constraintFragments : undefined,
    });
  }

  /**
   * Convert a View to a view fragment with nested column fragments.
   */
  #viewToFragment(v: View): ContextFragment {
    const columnFragments = v.columns.map((col) =>
      column({
        name: col.name,
        type: col.type,
        values: col.values,
        stats: col.stats,
      }),
    );

    return view({
      name: v.name,
      schema: v.schema,
      columns: columnFragments,
      definition: v.definition,
    });
  }

  /**
   * Convert a Relationship to a relationship fragment.
   * Infers cardinality from row counts if available.
   */
  #relationshipToFragment(
    rel: Relationship,
    sourceTable?: Table,
    targetTable?: Table,
  ): ContextFragment {
    const sourceCount = sourceTable?.rowCount;
    const targetCount = targetTable?.rowCount;

    let cardinality:
      'one-to-one' | 'one-to-many' | 'many-to-one' | 'many-to-many' | undefined;

    if (sourceCount != null && targetCount != null && targetCount > 0) {
      const ratio = sourceCount / targetCount;
      if (ratio > 5) {
        cardinality = 'many-to-one';
      } else if (ratio < 1.2 && ratio > 0.8) {
        cardinality = 'one-to-one';
      } else if (ratio < 0.2) {
        cardinality = 'one-to-many';
      }
    }

    return relationship({
      from: { table: rel.table, columns: rel.from },
      to: { table: rel.referenced_table, columns: rel.to },
      cardinality,
    });
  }
  format(sql: string): string {
    const decoded = this.#decodeShellEscapes(sql);
    try {
      return formatSql(decoded, { language: this.formatterLanguage });
    } catch {
      return decoded;
    }
  }

  #decodeShellEscapes(sql: string): string {
    return sql
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\([().*$])/g, '$1')
      .replace(/\\$/gm, '');
  }

  readonly #resolveScope = pMemoize(() => this.resolveAllowedEntities());

  async #analyzePolicy(sql: string): Promise<SqlPolicyViolation | null> {
    return this.#policyAnalyzer.analyze(sql, {
      resolveAllowedEntities: () => this.#resolveScope(),
    });
  }

  /** The decoded SQL when the policy allows it, or the policy's violation. */
  async #admit(
    sql: string,
  ): Promise<{ sql: string } | { error: SqlPolicyViolation }> {
    const decoded = this.#decodeShellEscapes(sql);
    const violation = await this.#analyzePolicy(decoded);
    if (violation) return { error: violation };
    return { sql: decoded };
  }

  /** The validator's refusal of SQL the policy admitted, if it refuses it. */
  async #check(
    sql: string,
  ): Promise<SqlDatabaseRejection | SqlCustomRejection | undefined> {
    try {
      const refusal = await this.validateImpl(sql);
      // An untyped host may answer any falsy value for valid SQL.
      if (refusal === undefined || !refusal) return undefined;
      return { kind: 'custom', message: refusal };
    } catch (error) {
      return {
        kind: 'database',
        payload: this.formatValidationError(sql, error),
        cause: error,
      };
    }
  }

  async validate(sql: string): Promise<SqlRejection | undefined> {
    const admitted = await this.#admit(sql);
    if ('error' in admitted) return admitted.error;
    return this.#check(admitted.sql);
  }

  async execute(sql: string): Promise<unknown> {
    return this.executeImpl(await this.enforceExecutionPolicy(sql));
  }

  /**
   * Validates and then executes SQL, checking it against the policy once.
   * Gives the policy's or the database's rejection in place of a result.
   */
  async run(
    sql: string,
  ): Promise<{ error: SqlRejection } | { result: unknown }> {
    const admitted = await this.#admit(sql);
    if ('error' in admitted) return admitted;
    const error = await this.#check(admitted.sql);
    if (error) return { error };
    return { result: await this.executeImpl(admitted.sql) };
  }

  protected async enforceExecutionPolicy(sql: string): Promise<string> {
    const decoded = this.#decodeShellEscapes(sql);
    const violation = await this.#analyzePolicy(decoded);
    if (violation?.kind === 'read-only') {
      throw new SQLReadOnlyError(violation.message);
    }
    if (violation?.kind === 'scope') {
      throw new SQLScopeError(violation.payload);
    }
    return decoded;
  }

  abstract executeImpl(sql: string): unknown;
  /**
   * Asks the database whether it accepts SQL. A thrown error is the
   * database's refusal, which {@link formatValidationError} classifies; a
   * returned message is the host's own refusal, given as it is.
   */
  abstract validateImpl(
    sql: string,
  ): Promise<string | undefined> | string | undefined;

  /** Classifies what {@link validateImpl} threw. */
  formatValidationError(sql: string, error: unknown): SQLDatabaseErrorPayload {
    return {
      error: Error.isError(error)
        ? error.message
        : typeof error === 'string'
          ? error
          : 'Unknown error occurred',
      error_type: 'UNKNOWN_ERROR',
      suggestion: 'Review the query and try again',
      sql_attempted: sql,
    };
  }

  /**
   * Run an introspection query and check every row against `row`, the shape
   * the driver returns for that query. A row of any other shape throws.
   */
  async runQuery<RowSchema extends z.ZodType>(
    sql: string,
    row: RowSchema,
  ): Promise<z.output<RowSchema>[]> {
    const rows = z.array(row).safeParse(await this.queryRows(sql));
    if (!rows.success) {
      throw new Error(
        `${this.constructor.name} introspection query returned rows of an unexpected shape:\n${z.prettifyError(rows.error)}\nSQL: ${sql.trim()}`,
        { cause: rows.error },
      );
    }
    return rows.data;
  }

  /**
   * Run an introspection query through the driver and return its rows as the
   * driver produced them.
   */
  protected abstract queryRows(sql: string): Promise<unknown[]> | unknown[];

  /**
   * The rows in a driver's execute() result: the result itself when it is an
   * array, otherwise the first array found at one of `paths` (dot-separated,
   * so `recordsets.0` reads `result.recordsets[0]`).
   */
  protected rowsFrom(result: unknown, paths: readonly string[]): unknown[] {
    if (Array.isArray(result)) return result;
    for (const path of paths) {
      const rows = path
        .split('.')
        .reduce<unknown>(
          (value, key) =>
            typeof value === 'object' && value !== null
              ? Reflect.get(value, key)
              : undefined,
          result,
        );
      if (Array.isArray(rows)) return rows;
    }
    throw new Error(
      `${this.constructor.name} execute() must return an array of rows or an object holding one at ${paths.map((path) => `result.${path}`).join(', ')}.`,
    );
  }

  /**
   * Quote an identifier (table/column name) for safe use in SQL.
   * Each database uses different quoting styles.
   */
  abstract quoteIdentifier(name: string): string;

  /**
   * Escape a string value for safe use in SQL.
   * Each database escapes different characters.
   */
  abstract escape(value: string): string;

  /**
   * Build a SELECT query to sample rows from a table.
   * Each database uses different syntax for limiting rows (LIMIT vs TOP).
   */
  abstract buildSampleRowsQuery(
    tableName: string,
    columns: string[] | undefined,
    limit: number,
  ): string;

  /**
   * Convert unknown database value to number.
   * Handles number, bigint, and string types.
   */
  toNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'bigint') {
      return Number(value);
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  /**
   * Parse a potentially qualified table name into schema and table parts.
   */
  parseTableName(name: string): { schema: string; table: string } {
    if (name.includes('.')) {
      const [schema, ...rest] = name.split('.');
      return { schema, table: rest.join('.') };
    }
    return { schema: this.defaultSchema ?? '', table: name };
  }

  /**
   * Escape a string value for use in SQL string literals (single quotes).
   * Used in WHERE clauses like: WHERE name = '${escapeString(value)}'
   */
  escapeString(value: string): string {
    return value.replace(/'/g, "''");
  }

  /**
   * Build a SQL filter clause to include/exclude schemas.
   * @param columnName - The schema column name (e.g., 'TABLE_SCHEMA')
   * @param allowedSchemas - If provided, filter to these schemas only
   */
  buildSchemaFilter(columnName: string, allowedSchemas?: string[]): string {
    if (allowedSchemas && allowedSchemas.length > 0) {
      const values = allowedSchemas
        .map((s) => `'${this.escapeString(s)}'`)
        .join(', ');
      return `AND ${columnName} IN (${values})`;
    }
    if (this.systemSchemas.length > 0) {
      const values = this.systemSchemas
        .map((s) => `'${this.escapeString(s)}'`)
        .join(', ');
      return `AND ${columnName} NOT IN (${values})`;
    }
    return '';
  }
}

export function filterTablesByName<T extends { name: string }>(
  tables: T[],
  filter: TablesFilter | undefined,
): T[] {
  if (!filter) return tables;
  return tables.filter((table) => matchesFilter(table.name, filter));
}

export function filterRelationshipsByTables(
  relationships: Relationship[],
  tableNames: Set<string> | undefined,
): Relationship[] {
  if (tableNames === undefined) {
    return relationships;
  }
  if (tableNames.size === 0) {
    return [];
  }
  return relationships.filter(
    (it) => tableNames.has(it.table) || tableNames.has(it.referenced_table),
  );
}

export function applyTablesFilter(
  tables: Table[],
  relationships: Relationship[],
  filter: TablesFilter | undefined,
): { tables: Table[]; relationships: Relationship[] } {
  if (!filter) {
    return { tables, relationships };
  }

  const allowedNames = new Set(
    getTablesWithRelated(tables, relationships, filter),
  );

  return {
    tables: tables.filter((table) => allowedNames.has(table.name)),
    relationships: filterRelationshipsByTables(relationships, allowedNames),
  };
}

export function matchesFilter(
  tableName: string,
  filter: TablesFilter,
): boolean {
  if (Array.isArray(filter)) {
    return filter.includes(tableName);
  }
  return filter.test(tableName);
}

export function getTablesWithRelated(
  allTables: Table[],
  relationships: Relationship[],
  filter: TablesFilter,
): string[] {
  const matchedTables = filterTablesByName(allTables, filter).map(
    (it) => it.name,
  );

  if (matchedTables.length === 0) {
    return [];
  }

  const adjacency = new Map<string, Set<string>>();
  const link = (from: string, to: string) => {
    const neighbors = adjacency.get(from);
    if (neighbors) neighbors.add(to);
    else adjacency.set(from, new Set([to]));
  };

  for (const rel of relationships) {
    link(rel.table, rel.referenced_table);
    link(rel.referenced_table, rel.table);
  }

  const result = new Set<string>(matchedTables);
  const queue = [...matchedTables];

  // The loop also visits the names it appends to the queue.
  for (const current of queue) {
    const neighbors = adjacency.get(current);

    if (!neighbors) {
      continue;
    }

    for (const neighbor of neighbors) {
      if (!result.has(neighbor)) {
        result.add(neighbor);
        queue.push(neighbor);
      }
    }
  }

  return Array.from(result);
}
