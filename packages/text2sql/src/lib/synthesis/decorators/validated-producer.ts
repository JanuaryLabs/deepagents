import type { Adapter } from '../../adapters/adapter.ts';
import type { SqlRejection } from '../../adapters/sql-rejection.ts';
import { type ExtractedPair, PairProducer } from '../types.ts';

export interface ValidatedProducerOptions {
  execute?: boolean;
  removeInvalid?: boolean;
}

export interface ValidatedPair extends ExtractedPair {
  rowCount?: number;
  error?: SqlRejection;
}
/**
 * ValidatedProducer - Validate SQL from another producer.
 *
 * Wraps another PairProducer and validates each SQL query,
 * optionally executing to attach results.
 */
export class ValidatedProducer extends PairProducer<ValidatedPair> {
  readonly #producer: PairProducer;
  readonly #adapter: Adapter;
  readonly #options: ValidatedProducerOptions;

  /**
   * @param producer - Source producer to validate
   * @param adapter - Database adapter for SQL validation
   * @param options - Validation configuration
   */
  constructor(
    producer: PairProducer,
    adapter: Adapter,
    options: ValidatedProducerOptions = {},
  ) {
    super();
    this.#producer = producer;
    this.#adapter = adapter;
    this.#options = options;
  }

  /**
   * Produces pairs with SQL validation applied, optionally executing queries.
   * @returns Validated pairs with error/rowCount metadata attached
   */
  async *produce(): AsyncGenerator<ValidatedPair[]> {
    for await (const chunk of this.#producer.produce()) {
      const validated: ValidatedPair[] = [];

      for (const pair of chunk) {
        const error = await this.#adapter.validate(pair.sql);

        if (error) {
          if (!this.#options.removeInvalid) {
            validated.push({
              ...pair,
              success: false,
              error,
            });
          }
          continue;
        }

        let rowCount: number | undefined;
        if (this.#options.execute) {
          const result = await this.#adapter.execute(pair.sql);
          rowCount = Array.isArray(result) ? result.length : undefined;
        }

        validated.push({
          ...pair,
          success: true,
          rowCount,
        });
      }

      if (validated.length) {
        yield validated;
      }
    }
  }
}
