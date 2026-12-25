import { z } from 'zod';

import type { Adapter, AdapterInfo } from '../adapter.ts';
import { InfoGrounding } from '../groundings/info.grounding.ts';

const infoRow = z.object({ version: z.string(), database: z.string() });

export class ClickHouseInfoGrounding extends InfoGrounding {
  readonly #adapter: Adapter;

  constructor(adapter: Adapter) {
    super();
    this.#adapter = adapter;
  }

  protected override async collectInfo(): Promise<AdapterInfo> {
    const rows = await this.#adapter.runQuery(
      'SELECT version() AS version, currentDatabase() AS database',
      infoRow,
    );
    const row = rows.at(0);
    const database = row?.database;
    return {
      dialect: 'clickhouse',
      version: row?.version,
      database: database === '' ? undefined : database,
      details: {
        identifierQuote: '`',
        qualifiedTable: 'database.table',
      },
    };
  }
}
