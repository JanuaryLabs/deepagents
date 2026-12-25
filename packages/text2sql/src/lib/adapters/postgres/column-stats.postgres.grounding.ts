import { z } from 'zod';

import type { Adapter, ColumnStats } from '../adapter.ts';
import { ColumnStatsGrounding } from '../groundings/column-stats.grounding.ts';
import type { Column, GroundingContext } from '../groundings/context.ts';
import { numericValue } from '../groundings/rows.ts';

/**
 * A pg_stats row. null_frac, n_distinct and correlation are float4, which pg
 * reads as numbers; histogram_bounds is cast to its text form '{a,b}'.
 * correlation and histogram_bounds are null when ANALYZE did not compute them.
 */
const pgStatsRow = z.object({
  schemaname: z.string(),
  tablename: z.string(),
  attname: z.string(),
  null_frac: z.number().nullable(),
  n_distinct: z.number().nullable(),
  histogram_bounds: z.string().nullable(),
  correlation: z.number().nullable(),
});

type PgStatsRow = z.output<typeof pgStatsRow>;

/**
 * MIN/MAX cast to text; AVG of a numeric expression is numeric, which pg
 * returns as a decimal string. All three are null for an empty table.
 */
const liveStatsRow = z.object({
  min_value: z.string().nullable(),
  max_value: z.string().nullable(),
  null_fraction: numericValue.nullable(),
});

export class PostgresColumnStatsGrounding extends ColumnStatsGrounding {
  #adapter: Adapter;
  #pgStatsCache = new Map<string, Map<string, PgStatsRow>>();

  constructor(adapter: Adapter) {
    super();
    this.#adapter = adapter;
  }

  override async execute(ctx: GroundingContext): Promise<void> {
    await this.#fetchAllPgStats(ctx);
    await super.execute(ctx);
  }

  async #fetchAllPgStats(ctx: GroundingContext): Promise<void> {
    const allContainers = [...ctx.tables, ...ctx.views];
    if (allContainers.length === 0) return;

    const conditions = allContainers.map((container) => {
      const { schema, table } = this.#adapter.parseTableName(container.name);
      return `(schemaname = '${this.#adapter.escapeString(schema)}' AND tablename = '${this.#adapter.escapeString(table)}')`;
    });

    const rows = await this.#adapter.runQuery(
      `
      SELECT
        schemaname,
        tablename,
        attname,
        null_frac,
        n_distinct,
        histogram_bounds::text,
        correlation
      FROM pg_stats
      WHERE ${conditions.join(' OR ')}
    `,
      pgStatsRow,
    );

    for (const row of rows) {
      const tableName = allContainers.find((c) => {
        const { schema, table } = this.#adapter.parseTableName(c.name);
        return schema === row.schemaname && table === row.tablename;
      })?.name;
      if (tableName === undefined || tableName === '') continue;

      let map = this.#pgStatsCache.get(tableName);
      if (!map) {
        map = new Map();
        this.#pgStatsCache.set(tableName, map);
      }
      map.set(row.attname, row);
    }
  }

  protected override async collectStats(
    tableName: string,
    column: Column,
  ): Promise<ColumnStats | undefined> {
    const cached = this.#pgStatsCache.get(tableName)?.get(column.name);
    if (cached) {
      return this.#fromPgStats(cached);
    }

    return this.#collectStatsLive(tableName, column);
  }

  #fromPgStats(row: PgStatsRow): ColumnStats | undefined {
    const bounds =
      row.histogram_bounds !== null && row.histogram_bounds !== ''
        ? this.#parsePgArray(row.histogram_bounds)
        : undefined;

    const nullFraction = this.#adapter.toNumber(row.null_frac);
    const nDistinct = this.#adapter.toNumber(row.n_distinct);
    const correlation = this.#adapter.toNumber(row.correlation);

    const result: ColumnStats = {
      ...(bounds?.length !== undefined &&
        bounds.length !== 0 && { min: bounds[0] }),
      ...(bounds?.length !== undefined &&
        bounds.length !== 0 && { max: bounds.at(-1) }),
      ...(nullFraction != null && {
        nullFraction: Math.max(0, Math.min(1, nullFraction)),
      }),
      ...(nDistinct != null && { nDistinct }),
      ...(correlation != null && {
        correlation: Math.max(-1, Math.min(1, correlation)),
      }),
    };

    return Object.keys(result).length > 0 ? result : undefined;
  }

  async #collectStatsLive(
    tableName: string,
    column: Column,
  ): Promise<ColumnStats | undefined> {
    if (!this.#shouldCollectStats(column.type)) {
      return undefined;
    }

    const { schema, table } = this.#adapter.parseTableName(tableName);
    const tableIdentifier = `${this.#adapter.quoteIdentifier(schema)}.${this.#adapter.quoteIdentifier(table)}`;
    const columnIdentifier = this.#adapter.quoteIdentifier(column.name);

    const rows = await this.#adapter.runQuery(
      `
      SELECT
        MIN(${columnIdentifier})::text AS min_value,
        MAX(${columnIdentifier})::text AS max_value,
        AVG(CASE WHEN ${columnIdentifier} IS NULL THEN 1.0 ELSE 0.0 END) AS null_fraction
      FROM ${tableIdentifier}
    `,
      liveStatsRow,
    );

    if (!rows.length) {
      return undefined;
    }

    const min = rows[0]?.min_value;
    const max = rows[0]?.max_value;
    const nullFraction = this.#adapter.toNumber(rows[0]?.null_fraction);

    if (min == null && max == null && nullFraction == null) {
      return undefined;
    }

    return {
      min: min ?? undefined,
      max: max ?? undefined,
      nullFraction:
        nullFraction != null && Number.isFinite(nullFraction)
          ? Math.max(0, Math.min(1, nullFraction))
          : undefined,
    };
  }

  #shouldCollectStats(type: string | undefined): boolean {
    if (type === undefined || type === '') {
      return false;
    }
    const normalized = type.toLowerCase();
    return /int|real|numeric|double|float|decimal|date|time|serial/.test(
      normalized,
    );
  }

  #parsePgArray(text: string): string[] {
    const inner =
      text.startsWith('{') && text.endsWith('}') ? text.slice(1, -1) : text;

    if (!inner) {
      return [];
    }

    const values: string[] = [];
    let current = '';
    let inQuote = false;

    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];

      if (inQuote) {
        if (ch === '"' && inner[i + 1] === '"') {
          current += '"';
          i++;
        } else if (ch === '"') {
          inQuote = false;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inQuote = true;
      } else if (ch === ',') {
        values.push(current);
        current = '';
      } else {
        current += ch;
      }
    }

    values.push(current);
    return values;
  }
}
