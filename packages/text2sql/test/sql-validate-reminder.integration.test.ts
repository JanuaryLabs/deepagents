import type {
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
} from '@ai-sdk/provider';
import { open } from '@zukhruf/sqlite-open';
import {
  generateId,
  isToolUIPart,
  simulateReadableStream,
  validateUIMessages,
} from 'ai';
import {
  MockLanguageModelV4,
  convertReadableStreamToArray as drain,
} from 'ai/test';
import { InMemoryFs } from 'just-bash';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ContextEngine,
  InMemoryContextStore,
  agent,
  chat,
} from '@deepagents/context';
import { createBashTool } from '@deepagents/sandbox';
import { createVirtualSandbox } from '@deepagents/sandbox/virtual';
import {
  Text2Sql,
  createSqlCommand,
  sqlValidateReminder,
} from '@deepagents/text2sql';
import { Sqlite, info, tables } from '@deepagents/text2sql/sqlite';

import { usage } from '../src/testing/usage.fixture.ts';

function sqlCommand() {
  const db = open(':memory:');
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`);
  db.exec(`INSERT INTO users (id, name) VALUES (1, 'Alice'), (2, 'Bob');`);
  const mem = new Sqlite({
    execute: (sql) => db.prepare(sql).all(),
    grounding: [tables(), info()],
  });
  const text2Sql = new Text2Sql({
    adapters: { mem },
  });
  return createSqlCommand(text2Sql).command;
}

// One `bash` tool call per command, in order, then a text step that stops.
function scriptedBash(commands: string[]) {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const call = model.doStreamCalls.length;
      const idx = call - 1;
      const id = `s${call}`;
      const chunks: LanguageModelV4StreamPart[] =
        idx < commands.length
          ? [
              {
                type: 'tool-call',
                toolCallId: `c${call}`,
                toolName: 'bash',
                input: JSON.stringify({
                  command: commands[idx],
                  reasoning: 'run the query',
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: '' },
                usage,
              },
            ]
          : [
              { type: 'text-start', id },
              { type: 'text-delta', id, delta: 'done' },
              { type: 'text-end', id },
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: '' },
                usage,
              },
            ];
      return {
        stream: simulateReadableStream({ chunks }),
      };
    },
  });
  return model;
}

// Drive a real agent loop over `commands` with the sql-validate reminder
// registered, and return the stored tool outputs in call order.
async function runToolOutputs(chatId: string, commands: string[]) {
  const backend = await createVirtualSandbox({
    fs: new InMemoryFs(),
    customCommands: [sqlCommand()],
  });
  await backend.run({ command: 'mkdir -p /workspace /sql' });
  const sandbox = await createBashTool({ sandbox: backend });

  const store = new InMemoryContextStore();
  const context = new ContextEngine({ store, chatId, userId: 'u1' });
  context.set(sqlValidateReminder());

  const model = scriptedBash(commands);
  const chatAgent = agent({
    sandbox,
    name: chatId,
    context,
    model,
  });

  await context.continue({
    id: generateId(),
    role: 'user',
    parts: [{ type: 'text', text: 'answer the question' }],
  });
  await drain(await chat(chatAgent));

  const branch = await store.getActiveBranch(chatId);
  const headMessageId = branch?.headMessageId ?? '';
  assert.notStrictEqual(headMessageId, '');
  const chain = await store.getMessageChain(headMessageId);
  const assistantMessages = await validateUIMessages({
    messages: chain
      .filter((entry) => entry.name === 'assistant')
      .map((entry) => entry.data),
  });
  const outputs = assistantMessages
    .flatMap((message) => message.parts)
    .filter(isToolUIPart)
    .filter((part) => part.state === 'output-available')
    .map((part) => {
      assert.ok(
        part.output instanceof Object,
        'stored tool output is an object',
      );
      return part.output;
    });
  return { model, outputs };
}

function reminderTextsIn(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) => {
    if (message.role !== 'user' || !Array.isArray(message.content)) return [];
    return message.content.flatMap((part) =>
      part.type === 'text' && part.text.startsWith('<system-reminder>')
        ? [part.text]
        : [],
    );
  });
}

const QUERY = 'sql run mem "SELECT id, name FROM users"';
const VALIDATE = 'sql validate mem "SELECT id, name FROM users"';

describe('sqlValidateReminder over a real agent loop', () => {
  it('nudges on a `sql run` that was not preceded by a validate', async () => {
    const { model, outputs } = await runToolOutputs('unvalidated', [QUERY]);
    const [runOutput] = outputs;
    assert.ok('exitCode' in runOutput, 'stored output stays raw');
    const lastCall = model.doStreamCalls.at(-1);
    assert.ok(lastCall);
    const reminders = reminderTextsIn(lastCall.prompt);
    assert.strictEqual(reminders.length, 1);
    assert.match(reminders[0], /sql validate/);
  });

  it('suppresses the nudge when the same query was already validated', async () => {
    const { model, outputs } = await runToolOutputs('validated', [
      VALIDATE,
      QUERY,
    ]);
    const [validateOutput, runOutput] = outputs;
    assert.ok(
      !('systemReminder' in validateOutput),
      'validate result is never nudged',
    );
    assert.ok(
      !('systemReminder' in runOutput),
      'run after a matching validate must not be nudged',
    );
    const lastCall = model.doStreamCalls.at(-1);
    assert.ok(lastCall);
    assert.deepStrictEqual(reminderTextsIn(lastCall.prompt), []);
  });
});
