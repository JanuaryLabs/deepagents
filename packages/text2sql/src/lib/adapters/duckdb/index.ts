import { groundingFor } from '../adapter.ts';
import type { ColumnValuesGroundingConfig } from '../groundings/column-values.grounding.ts';
import type { TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import {
  DuckDBColumnStatsGrounding,
  DuckDBColumnValuesGrounding,
  DuckDBConstraintGrounding,
  DuckDBIndexesGrounding,
  DuckDBInfoGrounding,
  DuckDBRowCountGrounding,
  DuckDBTableGrounding,
  DuckDBViewGrounding,
} from './duckdb.groundings.ts';
import { DuckDB } from './duckdb.ts';

export * from './duckdb.ts';
export { DuckDBSqlPolicyAnalyzer } from './duckdb.sql-policy.ts';

export function tables(config: TableGroundingConfig = {}) {
  return groundingFor(
    DuckDB,
    (adapter) => new DuckDBTableGrounding(adapter, config),
  );
}

export function info() {
  return groundingFor(DuckDB, (adapter) => new DuckDBInfoGrounding(adapter));
}

export function views(config: ViewGroundingConfig = {}) {
  return groundingFor(
    DuckDB,
    (adapter) => new DuckDBViewGrounding(adapter, config),
  );
}

export function constraints() {
  return groundingFor(
    DuckDB,
    (adapter) => new DuckDBConstraintGrounding(adapter),
  );
}

export function indexes() {
  return groundingFor(DuckDB, (adapter) => new DuckDBIndexesGrounding(adapter));
}

export function rowCount() {
  return groundingFor(
    DuckDB,
    (adapter) => new DuckDBRowCountGrounding(adapter),
  );
}

export function columnStats() {
  return groundingFor(
    DuckDB,
    (adapter) => new DuckDBColumnStatsGrounding(adapter),
  );
}

export function columnValues(config: ColumnValuesGroundingConfig = {}) {
  return groundingFor(
    DuckDB,
    (adapter) => new DuckDBColumnValuesGrounding(adapter, config),
  );
}

export default {
  tables,
  info,
  views,
  constraints,
  indexes,
  rowCount,
  columnStats,
  columnValues,
  DuckDB,
};
