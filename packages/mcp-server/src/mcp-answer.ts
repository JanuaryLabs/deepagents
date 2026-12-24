import type { InputRequiredResult } from '@modelcontextprotocol/server';

/** What a handler may return: its kind's result, or the SDK's request for input. */
export type Answer<T> =
  T | InputRequiredResult | Promise<T | InputRequiredResult>;
