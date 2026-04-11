import { MockLanguageModelV3 } from 'ai/test';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  type AdvisorContext,
  XmlRenderer,
  advisorConciseness,
  advisorStrategy,
  advisorTiming,
  createAdvisor,
} from '@deepagents/context';

const testUsage = {
  inputTokens: { total: 50, noCache: 50, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 20, text: 20, reasoning: 0 },
} as const;

function createAdvisorModel(text = 'Focus on error handling first.') {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: 'text' as const, text }],
      finishReason: { unified: 'stop' as const, raw: '' },
      usage: testUsage,
      warnings: [],
    }),
  });
}

function createContext(system = 'You are a coding assistant.'): AdvisorContext {
  return {
    system,
    messages: [
      {
        id: 'msg-1',
        role: 'user' as const,
        parts: [{ type: 'text' as const, text: 'Help me build a REST API' }],
      },
    ],
  };
}

describe('createAdvisor', () => {
  it('returns guidance from the advisor model', async () => {
    const model = createAdvisorModel('Use Express with validation middleware.');
    const ctx = createContext();
    const advisor = createAdvisor({ model }, ctx);

    const result = await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(result, 'Use Express with validation middleware.');
  });

  it('tracks call count', async () => {
    const model = createAdvisorModel();
    const ctx = createContext();
    const advisor = createAdvisor({ model }, ctx);

    assert.strictEqual(advisor.calls, 0);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(advisor.calls, 1);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-2', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(advisor.calls, 2);
  });

  it('enforces maxUses limit', async () => {
    const model = createAdvisorModel('guidance');
    const ctx = createContext();
    const advisor = createAdvisor({ model, maxUses: 2 }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );
    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-2', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    const third = await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-3', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(advisor.calls, 2);
    assert.ok(
      (third as string).includes('limit reached'),
      `Expected limit message, got: ${third}`,
    );
  });

  it('reads updated messages from mutable context', async () => {
    let receivedMessages: unknown[] = [];
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        receivedMessages = prompt;
        return {
          content: [{ type: 'text' as const, text: 'advice' }],
          finishReason: { unified: 'stop' as const, raw: '' },
          usage: testUsage,
          warnings: [],
        };
      },
    });

    const ctx = createContext();
    const advisor = createAdvisor({ model }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    const firstCallMessageCount = receivedMessages.length;

    ctx.messages.push({
      id: 'msg-2',
      role: 'assistant' as const,
      parts: [{ type: 'text' as const, text: 'Here is the API code...' }],
    });

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-2', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.ok(
      receivedMessages.length > firstCallMessageCount,
      `Expected more messages on second call. First: ${firstCallMessageCount}, Second: ${receivedMessages.length}`,
    );
  });

  it('tracks token usage', async () => {
    const model = createAdvisorModel();
    const ctx = createContext();
    const advisor = createAdvisor({ model }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );
    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-2', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(advisor.totalInputTokens, 100);
    assert.strictEqual(advisor.totalOutputTokens, 40);
  });

  it('fires onCall callback with call record', async () => {
    const model = createAdvisorModel();
    const ctx = createContext();
    const records: unknown[] = [];

    const advisor = createAdvisor(
      { model, onCall: (record) => records.push(record) },
      ctx,
    );

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(records.length, 1);
    const record = records[0] as { index: number; inputTokens: number };
    assert.strictEqual(record.index, 0);
    assert.strictEqual(record.inputTokens, 50);
  });

  it('resets usage counters', async () => {
    const model = createAdvisorModel();
    const ctx = createContext();
    const advisor = createAdvisor({ model }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.strictEqual(advisor.calls, 1);
    assert.strictEqual(advisor.totalInputTokens, 50);

    advisor.reset();

    assert.strictEqual(advisor.calls, 0);
    assert.strictEqual(advisor.totalInputTokens, 0);
    assert.strictEqual(advisor.totalOutputTokens, 0);
  });

  it('includes conciseness instruction by default', async () => {
    let receivedSystem = '';
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        const systemMsg = (prompt as { role: string; content: string }[]).find(
          (m) => m.role === 'system',
        );
        receivedSystem = systemMsg?.content ?? '';
        return {
          content: [{ type: 'text' as const, text: 'advice' }],
          finishReason: { unified: 'stop' as const, raw: '' },
          usage: testUsage,
          warnings: [],
        };
      },
    });

    const ctx = createContext();
    const advisor = createAdvisor({ model }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.ok(
      receivedSystem.includes('under 100 words'),
      'Expected conciseness instruction in system prompt',
    );
  });

  it('omits conciseness instruction when concise is false', async () => {
    let receivedSystem = '';
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        const systemMsg = (prompt as { role: string; content: string }[]).find(
          (m) => m.role === 'system',
        );
        receivedSystem = systemMsg?.content ?? '';
        return {
          content: [{ type: 'text' as const, text: 'advice' }],
          finishReason: { unified: 'stop' as const, raw: '' },
          usage: testUsage,
          warnings: [],
        };
      },
    });

    const ctx = createContext();
    const advisor = createAdvisor({ model, concise: false }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.ok(
      !receivedSystem.includes('under 100 words'),
      'Expected no conciseness instruction when concise=false',
    );
  });

  it('passes executor system prompt to advisor', async () => {
    let receivedSystem = '';
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        const systemMsg = (prompt as { role: string; content: string }[]).find(
          (m) => m.role === 'system',
        );
        receivedSystem = systemMsg?.content ?? '';
        return {
          content: [{ type: 'text' as const, text: 'advice' }],
          finishReason: { unified: 'stop' as const, raw: '' },
          usage: testUsage,
          warnings: [],
        };
      },
    });

    const ctx = createContext('You are a database expert.');
    const advisor = createAdvisor({ model }, ctx);

    await advisor.tool.execute!(
      {} as never,
      { toolCallId: 'tc-1', abortSignal: AbortSignal.timeout(5000) } as never,
    );

    assert.ok(
      receivedSystem.includes('You are a database expert.'),
      'Expected executor system prompt embedded in advisor prompt',
    );
  });
});

describe('advisor fragment builders', () => {
  it('advisorTiming renders via XmlRenderer', () => {
    const renderer = new XmlRenderer();
    const fragment = advisorTiming();
    const rendered = renderer.render([fragment]);

    assert.ok(rendered.includes('advisor'), 'Expected advisor trigger');
    assert.ok(rendered.includes('BEFORE'), 'Expected timing instructions');
    assert.ok(rendered.includes('STUCK'), 'Expected stuck guidance');
  });

  it('advisorConciseness renders a hint', () => {
    const renderer = new XmlRenderer();
    const fragment = advisorConciseness();
    const rendered = renderer.render([fragment]);

    assert.ok(rendered.includes('hint'), 'Expected hint tag');
    assert.ok(
      rendered.includes('actionable directives'),
      'Expected conciseness content',
    );
  });

  it('advisorStrategy returns both timing and conciseness fragments', () => {
    const fragments = advisorStrategy();
    assert.strictEqual(fragments.length, 2);
    assert.strictEqual(fragments[0].name, 'workflow');
    assert.strictEqual(fragments[1].name, 'hint');
  });
});
