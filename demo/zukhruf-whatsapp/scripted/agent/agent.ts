import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { defineAgent } from 'eve';
import { appendFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

import { scriptedModel, text, toolCall } from '@deepagents/eve-testing/model';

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
const everyFirstCall: PromiseWithResolvers<void> = Promise.withResolvers();
const firstCallsInFlight = new Set<string>();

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

const model = scriptedModel({
  answer: async ({ prompt }) => {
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
    if (member === 'researcher' && call === 1) {
      return toolCall('reply_to_group', {
        message: 'The evidence supports a small pilot first.',
      });
    }
    return text(
      member === 'researcher'
        ? 'Reply posted.'
        : 'I have nothing useful to add.',
    );
  },
});

export default defineAgent({
  model,
  modelContextWindowTokens: 64_000,
  experimental: { workflow: { world: '#world', retention: 'default' } },
});
