import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { defineAgent } from 'eve';
import { appendFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

/**
 * The test's model, copied over the app's `agent/agent.ts` before `eve build`.
 * It names the member from the system prompt and appends one JSON line per
 * call to `TEST_PROMPTS_FILE`: the member, its call count, how many members'
 * first calls were in flight when this one started, and the prompt. Each
 * member's first call waits until `TEST_GROUP_SIZE` first calls have started
 * (or 60 s passed), so the record shows whether they ran at once. The
 * researcher's first call posts to the group; every other call answers in
 * private text.
 */

const env = process.env;
const groupSize = Number(env.TEST_GROUP_SIZE);
const calls = new Map<string, number>();
const everyFirstCall = Promise.withResolvers<void>();
const firstCallsInFlight = new Set<string>();

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

function promptedMember(prompt: LanguageModelV4Prompt): string {
  const system = prompt
    .flatMap((message) => (message.role === 'system' ? [message.content] : []))
    .join('\n');
  const name = /You are (?<name>\w+) in a WhatsApp-style group chat/.exec(
    system,
  )?.groups?.name;
  if (name === undefined) throw new Error(`No member in: ${system}`);
  return name;
}

function text(delta: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'text-start', id: 'text-1' },
    { type: 'text-delta', id: 'text-1', delta },
    { type: 'text-end', id: 'text-1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage,
    },
  ];
}

const model = new MockLanguageModelV4({
  provider: 'test',
  modelId: 'test-mock',
  doStream: async ({ prompt }) => {
    const member = promptedMember(prompt);
    const call = (calls.get(member) ?? 0) + 1;
    calls.set(member, call);
    if (call === 1) firstCallsInFlight.add(member);
    if (call === 1 && calls.size === groupSize) everyFirstCall.resolve();
    await appendFile(
      env.TEST_PROMPTS_FILE ?? '',
      `${JSON.stringify({
        member,
        call,
        inFlight: call === 1 ? firstCallsInFlight.size : 0,
        prompt,
      })}\n`,
    );
    if (call === 1) {
      await Promise.race([everyFirstCall.promise, setTimeout(60_000)]);
      firstCallsInFlight.delete(member);
    }
    const parts: LanguageModelV4StreamPart[] =
      member === 'researcher' && call === 1
        ? [
            {
              type: 'tool-call',
              toolCallId: 'research-reply',
              toolName: 'reply_to_group',
              input: JSON.stringify({
                message: 'The evidence supports a small pilot first.',
              }),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: undefined },
              usage,
            },
          ]
        : text(
            member === 'researcher'
              ? 'Reply posted.'
              : 'I have nothing useful to add.',
          );
    return {
      stream: simulateReadableStream<LanguageModelV4StreamPart>({
        chunkDelayInMs: 0,
        chunks: [{ type: 'stream-start', warnings: [] }, ...parts],
      }),
    };
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
