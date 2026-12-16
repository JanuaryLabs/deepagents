import type { Adapter } from '../adapter.ts';
import type { TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import { ClickHouse } from './clickhouse.ts';
import { ClickHouseConstraintGrounding } from './constraint.clickhouse.grounding.ts';
import { ClickHouseIndexesGrounding } from './indexes.clickhouse.grounding.ts';
import { ClickHouseInfoGrounding } from './info.clickhouse.grounding.ts';
import { ClickHouseRowCountGrounding } from './row-count.clickhouse.grounding.ts';
import { ClickHouseTableGrounding } from './table.clickhouse.grounding.ts';
import { ClickHouseViewGrounding } from './view.clickhouse.grounding.ts';

export * from './clickhouse.ts';
export { ClickHouseSqlPolicyAnalyzer } from './clickhouse.sql-policy.ts';

export function tables(config: TableGroundingConfig = {}) {
  return (adapter: Adapter) => new ClickHouseTableGrounding(adapter, config);
}

export function views(config: ViewGroundingConfig = {}) {
  return (adapter: Adapter) => new ClickHouseViewGrounding(adapter, config);
}

export function info() {
  return (adapter: Adapter) => new ClickHouseInfoGrounding(adapter);
}

export function indexes() {
  return (adapter: Adapter) => new ClickHouseIndexesGrounding(adapter);
}

export function rowCount() {
  return (adapter: Adapter) => new ClickHouseRowCountGrounding(adapter);
}

export function constraints() {
  return (adapter: Adapter) => new ClickHouseConstraintGrounding(adapter);
}

export default {
  ClickHouse,
  constraints,
  indexes,
  info,
  rowCount,
  tables,
  views,
};
