import type {
  PostgresParameter,
  PostgresQueryable,
} from '@zukhruf/sql/postgres';
import type { Db } from 'pg-boss';
import { z } from 'zod';

/** pg-boss types the values of a statement as unknown; it writes them for pg, whose scalars and arrays the port takes. */
const parametersSchema = z.custom<PostgresParameter[]>();

/** pg-boss's `Db` over the Postgres port, so that a job commits with the rows of a store. */
export class QueryableDb implements Db {
  readonly #queryable: PostgresQueryable;

  constructor(queryable: PostgresQueryable) {
    this.#queryable = queryable;
  }

  async executeSql(text: string, values: unknown[] = []) {
    return {
      rows: [
        ...(await this.#queryable.query(text, parametersSchema.parse(values))),
      ],
    };
  }
}
