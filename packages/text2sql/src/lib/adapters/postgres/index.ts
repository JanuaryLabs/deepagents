import { type Adapter, groundingFor } from '../adapter.ts';
import { type ColumnValuesGroundingConfig } from '../groundings/column-values.grounding.ts';
import { type TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import { PostgresColumnStatsGrounding } from './column-stats.postgres.grounding.ts';
import { PostgresColumnValuesGrounding } from './column-values.postgres.grounding.ts';
import { PostgresConstraintGrounding } from './constraint.postgres.grounding.ts';
import { PostgresIndexesGrounding } from './indexes.postgres.grounding.ts';
import { PostgresInfoGrounding } from './info.postgres.grounding.ts';
import { Postgres } from './postgres.ts';
import { PostgresRowCountGrounding } from './row-count.postgres.grounding.ts';
import { PostgresTableGrounding } from './table.postgres.grounding.ts';
import { PostgresViewGrounding } from './view.postgres.grounding.ts';

export * from './postgres.ts';
export { policy } from './postgres.sql-policy.ts';

export function tables(config: TableGroundingConfig = {}) {
  return groundingFor(
    Postgres,
    (adapter) => new PostgresTableGrounding(adapter, config),
  );
}

export function info() {
  return (adapter: Adapter) => new PostgresInfoGrounding(adapter);
}

export function views(config: ViewGroundingConfig = {}) {
  return groundingFor(
    Postgres,
    (adapter) => new PostgresViewGrounding(adapter, config),
  );
}

export function columnStats() {
  return (adapter: Adapter) => {
    return new PostgresColumnStatsGrounding(adapter);
  };
}

export function columnValues(config: ColumnValuesGroundingConfig = {}) {
  return (adapter: Adapter) => {
    return new PostgresColumnValuesGrounding(adapter, config);
  };
}

export function indexes() {
  return (adapter: Adapter) => {
    return new PostgresIndexesGrounding(adapter);
  };
}

export function rowCount() {
  return (adapter: Adapter) => {
    return new PostgresRowCountGrounding(adapter);
  };
}

export function constraints() {
  return (adapter: Adapter) => {
    return new PostgresConstraintGrounding(adapter);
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
  Postgres,
};
