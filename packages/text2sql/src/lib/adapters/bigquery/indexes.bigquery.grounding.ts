import { z } from 'zod';

import { errors } from '../../../error-scope.ts';
import type { Table, TableIndex } from '../adapter.ts';
import type { GroundingContext } from '../groundings/context.ts';
import { IndexesGrounding } from '../groundings/indexes.grounding.ts';
import { int64 } from './bigquery-rows.ts';
import type { BigQuery } from './bigquery.ts';

/** COLUMNS: 'YES'/'NO' partitioning and the INT64 clustering position, if any. */
const indexHintRow = z.object({
  table_name: z.string().nullable(),
  column_name: z.string().nullable(),
  is_partitioning_column: z.string().nullable(),
  clustering_ordinal_position: int64.nullable(),
});

/** Reading the index hints of a dataset failed; the run goes on without them. */
class IndexHintsWarning extends Error {
  override readonly name = 'IndexHintsWarning';
  static {
    errors.brand(this, 'IndexHintsWarning');
  }
  readonly code = 'DEEPAGENTS_TEXT2SQL_BIGQUERY_INDEX_HINTS_FAILED';
  readonly detail: string;

  constructor(failure: unknown, dataset: string) {
    super(
      `Reading the partitioning and clustering columns of a dataset failed, and indexing goes on without its index hints: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.detail = `dataset: ${dataset}`;
  }
}

export class BigQueryIndexesGrounding extends IndexesGrounding {
  #adapter: BigQuery;

  constructor(adapter: BigQuery) {
    super();
    this.#adapter = adapter;
  }

  override async execute(ctx: GroundingContext): Promise<void> {
    const byDataset = new Map<string, Table[]>();
    for (const table of ctx.tables) {
      const { schema: dataset } = this.#adapter.parseTableName(table.name);
      const list = byDataset.get(dataset) ?? [];
      list.push(table);
      byDataset.set(dataset, list);
    }

    let current = 0;
    const total = ctx.tables.length;
    for (const [dataset, tables] of byDataset) {
      for (const table of tables) {
        current++;
        ctx.onProgress({
          type: 'phase:progress',
          phase: 'indexes',
          table: table.name,
          message: `Loading indexes for ${table.name}...`,
          current,
          total,
        });
      }
      try {
        await this.#batchIndexes(dataset, tables);
      } catch (error) {
        // Indexes are non-critical: the run goes on without them.
        process.emitWarning(new IndexHintsWarning(error, dataset));
      }
    }
  }

  async #batchIndexes(dataset: string, tables: Table[]): Promise<void> {
    const tableNames = tables.map(
      (t) => this.#adapter.parseTableName(t.name).table,
    );
    const inList = tableNames
      .map((n) => `'${this.#adapter.escapeString(n)}'`)
      .join(', ');

    const rows = await this.#adapter.runQuery(
      `
      SELECT table_name, column_name, is_partitioning_column, clustering_ordinal_position
      FROM ${this.#adapter.infoSchemaView(dataset, 'COLUMNS')}
      WHERE table_name IN (${inList})
        AND (is_partitioning_column = 'YES' OR clustering_ordinal_position IS NOT NULL)
      ORDER BY table_name, clustering_ordinal_position
    `,
      indexHintRow,
    );

    const byTable = new Map<
      string,
      {
        partition: string[];
        clustering: Array<{ name: string; pos: number }>;
      }
    >();

    for (const row of rows) {
      if (
        row.table_name === null ||
        row.table_name === '' ||
        row.column_name === null ||
        row.column_name === ''
      )
        continue;
      const entry = byTable.get(row.table_name) ?? {
        partition: [],
        clustering: [],
      };

      if ((row.is_partitioning_column ?? '').toUpperCase() === 'YES') {
        entry.partition.push(row.column_name);
      }
      if (row.clustering_ordinal_position != null) {
        entry.clustering.push({
          name: row.column_name,
          pos: row.clustering_ordinal_position,
        });
      }

      byTable.set(row.table_name, entry);
    }

    for (const table of tables) {
      const rawName = this.#adapter.parseTableName(table.name).table;
      const entry = byTable.get(rawName);
      if (!entry) continue;

      const indexes: TableIndex[] = [];

      if (entry.partition.length > 0) {
        indexes.push({
          name: `${rawName}_partition`,
          columns: entry.partition,
          type: 'PARTITION',
        });
      }

      if (entry.clustering.length > 0) {
        entry.clustering.sort((a, b) => a.pos - b.pos);
        indexes.push({
          name: `${rawName}_clustering`,
          columns: entry.clustering.map((c) => c.name),
          type: 'CLUSTERING',
        });
      }

      table.indexes = indexes;
      for (const idx of indexes) {
        for (const colName of idx.columns) {
          const column = table.columns.find((c) => c.name === colName);
          if (column) column.isIndexed = true;
        }
      }
    }
  }

  protected override async getIndexes(
    _tableName: string,
  ): Promise<TableIndex[]> {
    return [];
  }
}
