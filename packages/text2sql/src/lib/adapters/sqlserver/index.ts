import { type Adapter, groundingFor } from '../adapter.ts';
import { type ColumnValuesGroundingConfig } from '../groundings/column-values.grounding.ts';
import { type TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import { SqlServerColumnStatsGrounding } from './column-stats.sqlserver.grounding.ts';
import { SqlServerColumnValuesGrounding } from './column-values.sqlserver.grounding.ts';
import { SqlServerConstraintGrounding } from './constraint.sqlserver.grounding.ts';
import { SqlServerIndexesGrounding } from './indexes.sqlserver.grounding.ts';
import { SqlServerInfoGrounding } from './info.sqlserver.grounding.ts';
import { SqlServerRowCountGrounding } from './row-count.sqlserver.grounding.ts';
import { SqlServer } from './sqlserver.ts';
import { SqlServerTableGrounding } from './table.sqlserver.grounding.ts';
import { SqlServerViewGrounding } from './view.sqlserver.grounding.ts';

export * from '../../fs/mssql/mssql-fs.ts';
export * from './sqlserver.ts';
export { textPolicy } from './sqlserver.sql-policy.ts';
export {
  GrantedScope,
  NoRemoteOperators,
  planPolicy,
  SqlServerPlan,
  type Grants,
  type PlanFacts,
  type PlanOperators,
  type SqlServerPrincipal,
  type SqlServerSession,
} from './sqlserver-plan.ts';

export function tables(config: TableGroundingConfig = {}) {
  return groundingFor(
    SqlServer,
    (adapter) => new SqlServerTableGrounding(adapter, config),
  );
}

export function info() {
  return (adapter: Adapter) => new SqlServerInfoGrounding(adapter);
}

export function views(config: ViewGroundingConfig = {}) {
  return groundingFor(
    SqlServer,
    (adapter) => new SqlServerViewGrounding(adapter, config),
  );
}

export function columnStats() {
  return (adapter: Adapter) => {
    return new SqlServerColumnStatsGrounding(adapter);
  };
}

export function columnValues(config: ColumnValuesGroundingConfig = {}) {
  return (adapter: Adapter) => {
    return new SqlServerColumnValuesGrounding(adapter, config);
  };
}

export function indexes() {
  return (adapter: Adapter) => {
    return new SqlServerIndexesGrounding(adapter);
  };
}

export function rowCount() {
  return (adapter: Adapter) => {
    return new SqlServerRowCountGrounding(adapter);
  };
}

export function constraints() {
  return (adapter: Adapter) => {
    return new SqlServerConstraintGrounding(adapter);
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
  SqlServer,
};
