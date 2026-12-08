import type { SqlPolicyViolation } from './sql-policy.ts';

/**
 * Why the database refused SQL that the policy let through, as the adapter
 * classifies it: `error` is the database's own message and `error_type` the
 * adapter's class for it (such as MISSING_TABLE or BIGQUERY_ERROR).
 */
export interface SQLDatabaseErrorPayload {
  error: string;
  error_type: string;
  suggestion: string;
  sql_attempted: string;
}

/**
 * The database refused SQL in validate(). `cause` is what its validator threw
 * or returned (a driver error keeps its own code, such as SQL Server's
 * `number` or Postgres's `code`).
 */
export interface SqlDatabaseRejection {
  kind: 'database';
  payload: SQLDatabaseErrorPayload;
  cause: unknown;
}

/**
 * The host's validator returned `message` to refuse SQL. The message is the
 * host's own words and reaches the model as it is.
 */
export interface SqlCustomRejection {
  kind: 'custom';
  message: string;
}

/**
 * Why validate() or run() refused SQL: the policy found it writes
 * (`read-only`) or reads outside the grounded scope (`scope`), the database
 * refused it (`database`), or the host's validator returned a message
 * (`custom`).
 */
export type SqlRejection =
  SqlPolicyViolation | SqlDatabaseRejection | SqlCustomRejection;

/** The rejection in one line a person reads. */
export function rejectionMessage(rejection: SqlRejection): string {
  return rejection.kind === 'read-only' || rejection.kind === 'custom'
    ? rejection.message
    : rejection.payload.error;
}

/**
 * The rejection as the text a model reads: a payload as JSON, so it keeps
 * its suggestion and the entities the query may use; a message as it is.
 */
export function rejectionText(rejection: SqlRejection): string {
  return rejection.kind === 'read-only' || rejection.kind === 'custom'
    ? rejection.message
    : JSON.stringify(rejection.payload);
}
