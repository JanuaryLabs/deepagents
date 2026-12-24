import type { LanguageModelUsage } from 'ai';

type TokenDetails = 'inputTokenDetails' | 'outputTokenDetails';

/**
 * A usage as a store or a model recorded it. The AI SDK type promises the
 * token details, but a usage read back from chat metadata or built by a custom
 * provider can lack them.
 */
export type RecordedUsage = Omit<LanguageModelUsage, TokenDetails> &
  Partial<Pick<LanguageModelUsage, TokenDetails>>;
