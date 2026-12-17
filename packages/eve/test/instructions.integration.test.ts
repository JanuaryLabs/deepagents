import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { TemporaryFiles } from '@zukhruf/fs';
import { waitFor } from '@zukhruf/testing/async';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

import { facts, fixture, replies, send, settled, worldEnv } from './eve-app.ts';

/**
 * The file the fixture's model appends each prompt it reads to. Copied from
 * regenerate.integration.test.ts (strike 2): mirror a fix in both.
 */
async function recordedPrompts() {
  const directory = await new TemporaryFiles().directory('eve-prompts-');
  const path = join(directory.path, 'prompts.jsonl');
  await writeFile(path, '');
  return {
    path,
    async read(): Promise<LanguageModelV4Prompt[]> {
      return (await readFile(path, 'utf8'))
        .split('\n')
        .filter((line) => line !== '')
        .map((line): LanguageModelV4Prompt => JSON.parse(line));
    },
    async [Symbol.asyncDispose]() {
      await directory[Symbol.asyncDispose]();
    },
  };
}

/**
 * What the model reads of a prompt, past the system messages, one line per
 * message. Copied from regenerate.integration.test.ts (strike 2): mirror a fix
 * in both.
 */
function transcript(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) => {
    if (message.role === 'system') return [];
    const parts = message.content.map((part) => {
      switch (part.type) {
        case 'text':
          return part.text;
        case 'tool-call':
          return `call ${part.toolName}`;
        case 'tool-result':
          return `result ${part.toolName} ${JSON.stringify(part.output)}`;
        default:
          return part.type;
      }
    });
    return [`${message.role}: ${parts.join(' | ')}`];
  });
}

function systemMessages(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === 'system' ? [message.content] : [],
  );
}

const short = '<system-reminder>Keep answers short.</system-reminder>';
const pinged =
  '<system-reminder>Keep answers short.</system-reminder>\n<system-reminder><hint>Read the ping result first.</hint></system-reminder>';

test('fragmentInstructions hands every model call of every turn its own session’s fragments as one system message, rendered as the old engine rendered its system prompt', async (t) => {
  await using prompts = await recordedPrompts();
  await using database = await worldDatabase(t.signal);
  const env = {
    ...worldEnv(database.connectionString, {}),
    TEST_PROMPTS_FILE: prompts.path,
  };
  await using app = await buildEveApp(fixture('instructions-fixture/app'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using eve = await app.serve(env, t.signal);

  const first = await send(eve.origin, '/eve/v1/session', 'ping');
  await replies(eve.origin, first.sessionId, 1, t.signal);
  await send(eve.origin, `/eve/v1/session/${first.sessionId}`, 'again');
  await replies(eve.origin, first.sessionId, 2, t.signal);
  const firstCalls = (await prompts.read()).length;
  const second = await send(eve.origin, '/eve/v1/session', 'hello');
  await replies(eve.origin, second.sessionId, 1, t.signal);

  const asked = await prompts.read();
  const own = (sessionId: string) =>
    `<role>You are a concise assistant.</role>\n<session>${sessionId}</session>`;
  assert.deepStrictEqual(
    asked.map((prompt) =>
      systemMessages(prompt).filter((content) => content.startsWith('<role>')),
    ),
    [
      [own(first.sessionId)],
      [own(first.sessionId)],
      [own(first.sessionId)],
      [own(second.sessionId)],
    ],
  );
  assert.equal(firstCalls, 3);
});

test('reminderInstructions joins the history as a <system-reminder> user message when its content changes: ahead of the turn’s input, after a tool result mid-turn, and not again while it stays the same', async (t) => {
  await using prompts = await recordedPrompts();
  await using database = await worldDatabase(t.signal);
  const env = {
    ...worldEnv(database.connectionString, {}),
    TEST_PROMPTS_FILE: prompts.path,
  };
  await using app = await buildEveApp(fixture('instructions-fixture/app'), {
    env,
    skipSandboxPrewarm: true,
    signal: t.signal,
  });
  await using eve = await app.serve(env, t.signal);

  const { sessionId } = await send(eve.origin, '/eve/v1/session', 'hello');
  await replies(eve.origin, sessionId, 1, t.signal);
  for (const [turn, message] of ['ping', 'bye', 'again'].entries()) {
    await send(eve.origin, `/eve/v1/session/${sessionId}`, message);
    await replies(eve.origin, sessionId, turn + 2, t.signal);
  }

  const asked = await prompts.read();
  assert.deepStrictEqual(transcript(asked.at(-1) ?? []), [
    `user: ${short}`,
    'user: hello',
    'assistant: ok',
    'user: ping',
    'assistant: call ping',
    'tool: result ping {"type":"text","value":"pong"}',
    `user: ${pinged}`,
    'assistant: ok',
    `user: ${short}`,
    'user: bye',
    'assistant: ok',
    'user: again',
  ]);
  assert.equal(asked.length, 5);
});

test('fragmentInstructions fails the turn when it is handed a reminder() fragment, whose when only the context engine can evaluate', async (t) => {
  await using prompts = await recordedPrompts();
  await using database = await worldDatabase(t.signal);
  const env = {
    ...worldEnv(database.connectionString, {}),
    TEST_PROMPTS_FILE: prompts.path,
  };
  await using app = await buildEveApp(
    fixture('instructions-fixture/app', 'instructions-fixture/refusal'),
    { env, skipSandboxPrewarm: true, signal: t.signal },
  );
  await using eve = await app.serve(env, t.signal);

  const { sessionId } = await send(eve.origin, '/eve/v1/session', 'hello');
  const [turn] = await waitFor(
    async () => {
      const all = settled(await facts(eve.origin, sessionId));
      assert.equal(all.length, 1);
      return all;
    },
    { signal: t.signal },
  );

  assert.notEqual(turn?.data.outcome, 'completed');
  assert.match(
    JSON.stringify(turn?.data),
    /a reminder\(\) fragment is not a system instruction/,
  );
  assert.deepStrictEqual(await prompts.read(), []);
});
