import type { ContextFragment } from '@deepagents/context';

import { errors } from '../error-scope.ts';
import {
  AdapterIndexer,
  type Text2SqlIndexProgressHandler,
} from './adapter-index.ts';
import { validateAdapterNames } from './adapter-name.ts';
import { type Adapter } from './adapters/adapter.ts';
import {
  type SqlRejection,
  rejectionMessage,
} from './adapters/sql-rejection.ts';
import { type IndexCache } from './index-cache.ts';
import { type ExtractedPair, type PairProducer } from './synthesis/types.ts';

export interface Text2SqlConfig {
  adapters: Record<string, Adapter>;
  cache?: IndexCache;
}

export interface Text2SqlRunResult {
  rows: unknown[];
  columns: string[];
}

export interface Text2SqlIndexOptions {
  names?: readonly string[];
  onProgress?: Text2SqlIndexProgressHandler;
}

const text2SqlValidationMarker = Symbol.for(
  'deepagents.text2sql.Text2SqlValidationError',
);
const text2SqlUnknownAdapterMarker = Symbol.for(
  'deepagents.text2sql.Text2SqlUnknownAdapterError',
);

/**
 * Thrown by {@link Text2Sql.validate} and {@link Text2Sql.run} when the policy
 * or the database refuses SQL. `rejection` says why, as data; `message` says
 * it in one line, and `cause` is the database's own error when it refused.
 */
export class Text2SqlValidationError extends Error {
  override readonly name = 'Text2SqlValidationError';
  static {
    errors.brand(this, 'Text2SqlValidationError');
  }
  private readonly [text2SqlValidationMarker] = true;
  readonly rejection: SqlRejection;

  constructor(rejection: SqlRejection) {
    super(
      rejectionMessage(rejection),
      rejection.kind === 'database' ? { cause: rejection.cause } : undefined,
    );
    this.rejection = rejection;
  }

  static isInstance(error: unknown): error is Text2SqlValidationError {
    return (
      typeof error === 'object' &&
      error !== null &&
      text2SqlValidationMarker in error
    );
  }
}

export class Text2SqlUnknownAdapterError extends Error {
  override readonly name = 'Text2SqlUnknownAdapterError';
  static {
    errors.brand(this, 'Text2SqlUnknownAdapterError');
  }
  private readonly [text2SqlUnknownAdapterMarker] = true;
  readonly adapter: string;
  readonly available: readonly string[];

  constructor(adapter: string, available: readonly string[]) {
    const list = available.join(', ') || '(none configured)';
    super(`Unknown adapter "${adapter}". Available: ${list}`);
    this.adapter = adapter;
    this.available = available;
  }

  static isInstance(error: unknown): error is Text2SqlUnknownAdapterError {
    return (
      typeof error === 'object' &&
      error !== null &&
      text2SqlUnknownAdapterMarker in error
    );
  }
}

const text2SqlUnknownDatabaseMarker = Symbol.for(
  'deepagents.text2sql.Text2SqlUnknownDatabaseError',
);

/**
 * Thrown by {@link Text2Sql.resolveAdapterName} when a user-supplied `<db>`
 * token cannot be routed to an adapter (unknown name, or none given when more
 * than one is configured). Carries the requested token and the available names
 * so each port (CLI, sandbox command, JSON-RPC, MCP) can render it its own way.
 */
export class Text2SqlUnknownDatabaseError extends Error {
  override readonly name = 'Text2SqlUnknownDatabaseError';
  static {
    errors.brand(this, 'Text2SqlUnknownDatabaseError');
  }
  private readonly [text2SqlUnknownDatabaseMarker] = true;
  readonly requested: string | undefined;
  readonly available: readonly string[];

  constructor(requested: string | undefined, available: readonly string[]) {
    const list = available.join(', ') || '(none configured)';
    super(
      requested !== undefined && requested !== ''
        ? `unknown database "${requested}". Available: ${list}`
        : `no database specified. Available: ${list}`,
    );
    this.requested = requested;
    this.available = available;
  }

  static isInstance(error: unknown): error is Text2SqlUnknownDatabaseError {
    return (
      typeof error === 'object' &&
      error !== null &&
      text2SqlUnknownDatabaseMarker in error
    );
  }
}

export class Text2Sql {
  #config: { readonly adapters: Partial<Record<string, Adapter>> };
  #indexer: AdapterIndexer;

  constructor(config: Text2SqlConfig) {
    const adapterNames = Object.keys(config.adapters);
    if (adapterNames.length === 0) {
      throw new Error('Text2Sql requires at least one adapter');
    }
    validateAdapterNames(adapterNames);
    this.#config = config;
    this.#indexer = new AdapterIndexer({
      adapters: config.adapters,
      cache: config.cache,
    });
  }

  #requireAdapter(name: string): Adapter {
    const adapter = this.#config.adapters[name];
    if (!adapter) {
      throw new Text2SqlUnknownAdapterError(name, this.adapterNames());
    }
    return adapter;
  }

  adapterNames(): string[] {
    return Object.keys(this.#config.adapters);
  }

  hasAdapter(name: string): boolean {
    return name in this.#config.adapters;
  }

  /**
   * Resolve a user-supplied `<db>` token to a configured adapter name for the
   * surfaces that accept one (CLI, sandbox `sql` command, JSON-RPC daemon, MCP):
   * - exact match → that name
   * - no match (or omitted) but exactly one adapter configured → route to it
   * - otherwise → throw with the user-facing "unknown database" message
   *
   * Internal execution paths keep using the strict {@link Text2Sql.run}/
   * {@link Text2Sql.validate}, which reject an unknown name outright.
   */
  resolveAdapterName(db: string): string {
    if (!db || db.trim() === '') {
      const names = this.adapterNames();
      if (names.length === 1) return names[0];
      throw new Text2SqlUnknownDatabaseError(db, names);
    }
    if (this.hasAdapter(db)) {
      return db;
    }
    const names = this.adapterNames();
    if (names.length === 1) return names[0];
    throw new Text2SqlUnknownDatabaseError(db, names);
  }

  async validate(name: string, sql: string): Promise<string> {
    const adapter = this.#requireAdapter(name);
    const formatted = adapter.format(sql);
    const error = await adapter.validate(formatted);
    if (error) throw new Text2SqlValidationError(error);
    return formatted;
  }

  async run(name: string, sql: string): Promise<Text2SqlRunResult> {
    const adapter = this.#requireAdapter(name);
    const outcome = await adapter.run(adapter.format(sql));
    if ('error' in outcome) throw new Text2SqlValidationError(outcome.error);
    const { result } = outcome;
    if (!Array.isArray(result)) {
      throw new Error('adapter.run must give an array of rows');
    }
    const rows: unknown[] = result;
    const [first] = rows;
    const columns =
      typeof first === 'object' && first !== null ? Object.keys(first) : [];
    return { rows, columns };
  }

  async index(options: Text2SqlIndexOptions = {}): Promise<ContextFragment[]> {
    return this.#indexer.index({
      adapterNames: options.names,
      onProgress: options.onProgress,
    });
  }

  async toPairs(
    adapterName: string,
    factory: (adapter: Adapter) => PairProducer,
  ): Promise<ExtractedPair[]> {
    const adapter = this.#requireAdapter(adapterName);
    const producer = factory(adapter);
    return producer.toPairs();
  }
}
