import { type Adapter, groundingFor } from '../adapter.ts';
import { type ColumnValuesGroundingConfig } from '../groundings/column-values.grounding.ts';
import { type TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import { MysqlColumnStatsGrounding } from './column-stats.mysql.grounding.ts';
import { MysqlColumnValuesGrounding } from './column-values.mysql.grounding.ts';
import { MysqlConstraintGrounding } from './constraint.mysql.grounding.ts';
import { MysqlIndexesGrounding } from './indexes.mysql.grounding.ts';
import { MysqlInfoGrounding } from './info.mysql.grounding.ts';
import { Mariadb, Mysql } from './mysql.ts';
import { MysqlRowCountGrounding } from './row-count.mysql.grounding.ts';
import { MysqlTableGrounding } from './table.mysql.grounding.ts';
import { MysqlViewGrounding } from './view.mysql.grounding.ts';

export * from './mysql.ts';
export { policy } from './mysql.sql-policy.ts';

export function tables(config: TableGroundingConfig = {}) {
  return groundingFor(
    Mysql,
    (adapter) => new MysqlTableGrounding(adapter, config),
  );
}

export function info() {
  return (adapter: Adapter) => new MysqlInfoGrounding(adapter);
}

export function views(config: ViewGroundingConfig = {}) {
  return groundingFor(
    Mysql,
    (adapter) => new MysqlViewGrounding(adapter, config),
  );
}

export function columnStats() {
  return (adapter: Adapter) => {
    return new MysqlColumnStatsGrounding(adapter);
  };
}

export function columnValues(config: ColumnValuesGroundingConfig = {}) {
  return (adapter: Adapter) => {
    return new MysqlColumnValuesGrounding(adapter, config);
  };
}

export function indexes() {
  return (adapter: Adapter) => {
    return new MysqlIndexesGrounding(adapter);
  };
}

export function rowCount() {
  return (adapter: Adapter) => {
    return new MysqlRowCountGrounding(adapter);
  };
}

export function constraints() {
  return (adapter: Adapter) => {
    return new MysqlConstraintGrounding(adapter);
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
  Mysql,
  Mariadb,
};
