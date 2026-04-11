import type { LanguageModelV3 } from '@ai-sdk/provider';
import type { Tool, UIMessage } from 'ai';

export interface AdvisorConfig {
  model: LanguageModelV3;
  maxUses?: number;
  concise?: boolean;
  system?: string;
  onCall?: (record: AdvisorCallRecord) => void;
}

export interface AdvisorContext {
  system: string;
  messages: UIMessage[];
}

export interface AdvisorCallRecord {
  index: number;
  inputTokens: number;
  outputTokens: number;
  durationMs: number;
}

export interface AdvisorInstance {
  tool: Tool<Record<string, never>, string>;
  calls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  reset(): void;
}
