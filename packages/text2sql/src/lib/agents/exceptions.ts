import { type SqlRejection, rejectionText } from '../adapters/sql-rejection.ts';

const sqlValidationMarker = Symbol.for(
  'deepagents.text2sql.SQLValidationError',
);
const unanswerableSqlMarker = Symbol.for(
  'deepagents.text2sql.UnanswerableSQLError',
);
const sqlScopeMarker = Symbol.for('deepagents.text2sql.SQLScopeError');
const sqlReadOnlyMarker = Symbol.for('deepagents.text2sql.SQLReadOnlyError');

export type SQLScopeErrorType = 'OUT_OF_SCOPE' | 'SQL_SCOPE_PARSE_ERROR';

export interface SQLScopeErrorPayload {
  error: string;
  error_type: SQLScopeErrorType;
  suggestion: string;
  sql_attempted: string;
  referenced_entities?: string[];
  allowed_entities?: string[];
  parser_dialect?: string;
  parser_error?: string;
}

/**
 * Error thrown by toSql() when the SQL it generated is refused. `rejection`
 * says why, as data; `message` is the text the model reads on its retry.
 */
export class SQLValidationError extends Error {
  [sqlValidationMarker]: true;
  readonly rejection: SqlRejection;

  constructor(rejection: SqlRejection) {
    super(
      rejectionText(rejection),
      rejection.kind === 'database' ? { cause: rejection.cause } : undefined,
    );
    this.name = 'SQLValidationError';
    this.rejection = rejection;
    this[sqlValidationMarker] = true;
  }

  static isInstance(error: unknown): error is SQLValidationError {
    return (
      typeof error === 'object' &&
      error !== null &&
      sqlValidationMarker in error
    );
  }
}

/**
 * Error thrown when the question cannot be answered with the given schema.
 */
export class UnanswerableSQLError extends Error {
  [unanswerableSqlMarker]: true;

  constructor(message: string) {
    super(message);
    this.name = 'UnanswerableSQLError';
    this[unanswerableSqlMarker] = true;
  }

  static isInstance(error: unknown): error is UnanswerableSQLError {
    return (
      typeof error === 'object' &&
      error !== null &&
      unanswerableSqlMarker in error
    );
  }
}

/**
 * Error thrown by execute() when a query falls outside the grounded SQL
 * scope. `payload` says why, as data; `message` is its `error` line.
 */
export class SQLScopeError extends Error {
  [sqlScopeMarker]: true;
  readonly payload: SQLScopeErrorPayload;
  readonly errorType: SQLScopeErrorType;

  constructor(payload: SQLScopeErrorPayload) {
    super(payload.error);
    this.name = 'SQLScopeError';
    this.payload = payload;
    this.errorType = payload.error_type;
    this[sqlScopeMarker] = true;
  }

  static isInstance(error: unknown): error is SQLScopeError {
    return (
      typeof error === 'object' && error !== null && sqlScopeMarker in error
    );
  }
}

/**
 * Error thrown when a query is not read-only (does not start with SELECT or WITH).
 */
export class SQLReadOnlyError extends Error {
  [sqlReadOnlyMarker]: true;

  constructor(message: string) {
    super(message);
    this.name = 'SQLReadOnlyError';
    this[sqlReadOnlyMarker] = true;
  }

  static isInstance(error: unknown): error is SQLReadOnlyError {
    return (
      typeof error === 'object' && error !== null && sqlReadOnlyMarker in error
    );
  }
}
