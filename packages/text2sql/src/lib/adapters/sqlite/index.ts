import { type Adapter } from '../adapter.ts';
import { type ColumnValuesGroundingConfig } from '../groundings/column-values.grounding.ts';
import { type TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import { SqliteColumnStatsGrounding } from './column-stats.sqlite.grounding.ts';
import { SqliteColumnValuesGrounding } from './column-values.sqlite.grounding.ts';
import { SqliteConstraintGrounding } from './constraint.sqlite.grounding.ts';
import { SqliteIndexesGrounding } from './indexes.sqlite.grounding.ts';
import { SqliteInfoGrounding } from './info.sqlite.grounding.ts';
import { SqliteRowCountGrounding } from './row-count.sqlite.grounding.ts';
import { Sqlite } from './sqlite.ts';
import { SqliteTableGrounding } from './table.sqlite.grounding.ts';
import { SqliteViewGrounding } from './view.sqlite.grounding.ts';

export * from './sqlite.ts';
export { policy } from './sqlite.sql-policy.ts';

export function tables(config: TableGroundingConfig = {}) {
  return (adapter: Adapter) => new SqliteTableGrounding(adapter, config);
}

export function info() {
  return (adapter: Adapter) => new SqliteInfoGrounding(adapter);
}

export function views(config: ViewGroundingConfig = {}) {
  return (adapter: Adapter) => {
    return new SqliteViewGrounding(adapter, config);
  };
}

export function columnStats() {
  return (adapter: Adapter) => {
    return new SqliteColumnStatsGrounding(adapter);
  };
}

export function columnValues(config: ColumnValuesGroundingConfig = {}) {
  return (adapter: Adapter) => {
    return new SqliteColumnValuesGrounding(adapter, config);
  };
}

export function indexes() {
  return (adapter: Adapter) => {
    return new SqliteIndexesGrounding(adapter);
  };
}

export function rowCount() {
  return (adapter: Adapter) => {
    return new SqliteRowCountGrounding(adapter);
  };
}

export function constraints() {
  return (adapter: Adapter) => {
    return new SqliteConstraintGrounding(adapter);
  };
}

export default {
  tables,
  info,
  views,
  columnStats,
  columnValues,
  indexes,
  rowCount,
  constraints,
  Sqlite,
};
