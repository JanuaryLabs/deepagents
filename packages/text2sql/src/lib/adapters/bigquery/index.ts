import { groundingFor } from '../adapter.ts';
import { type TableGroundingConfig } from '../groundings/table.grounding.ts';
import type { ViewGroundingConfig } from '../groundings/view.grounding.ts';
import { BigQuery } from './bigquery.ts';
import { BigQueryConstraintGrounding } from './constraint.bigquery.grounding.ts';
import { BigQueryIndexesGrounding } from './indexes.bigquery.grounding.ts';
import { BigQueryInfoGrounding } from './info.bigquery.grounding.ts';
import { BigQueryRowCountGrounding } from './row-count.bigquery.grounding.ts';
import { BigQueryTableGrounding } from './table.bigquery.grounding.ts';
import { BigQueryViewGrounding } from './view.bigquery.grounding.ts';

export * from './bigquery.ts';
export { policy } from './bigquery.sql-policy.ts';

export function tables(config: TableGroundingConfig = {}) {
  return groundingFor(
    BigQuery,
    (adapter) => new BigQueryTableGrounding(adapter, config),
  );
}

export function info() {
  return groundingFor(
    BigQuery,
    (adapter) => new BigQueryInfoGrounding(adapter),
  );
}

export function views(config: ViewGroundingConfig = {}) {
  return groundingFor(
    BigQuery,
    (adapter) => new BigQueryViewGrounding(adapter, config),
  );
}

export function indexes() {
  return groundingFor(
    BigQuery,
    (adapter) => new BigQueryIndexesGrounding(adapter),
  );
}

export function rowCount() {
  return groundingFor(
    BigQuery,
    (adapter) => new BigQueryRowCountGrounding(adapter),
  );
}

export function constraints() {
  return groundingFor(
    BigQuery,
    (adapter) => new BigQueryConstraintGrounding(adapter),
  );
}

export default {
  tables,
  info,
  views,
  indexes,
  rowCount,
  constraints,
  BigQuery,
};
