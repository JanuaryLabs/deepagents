import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it } from 'vitest';

import { formatUsageFigures } from './usage.ts';

/** The locale of the page a test runs in, which `toLocaleString()` takes when it is given none. */
const ambientLocale = new AsyncLocalStorage<string>();
Number.prototype.toLocaleString = function (this: number, locales, options) {
  return new Intl.NumberFormat(
    locales ?? ambientLocale.getStore(),
    options,
  ).format(this);
};

describe('formatUsageFigures', () => {
  it('groups the total tokens in en-US like the other values when the ambient locale is de-DE', () => {
    const figures = ambientLocale.run('de-DE', () =>
      formatUsageFigures({
        inputTokens: 1_200_000,
        outputTokens: 34_567,
        reasoningTokens: null,
        totalTokens: 1_234_567,
        cachedInputTokens: null,
      }),
    );

    expect(figures).toEqual({
      input: '1.2M',
      output: '34.6K',
      total: '1,234,567',
      cached: undefined,
    });
  });
});
