import { TemporaryFiles } from '@zukhruf/fs';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { isRecord } from '@deepagents/context';
import * as reminderApi from '@deepagents/experimental/coding-agent-reminders';
import {
  type ClaudeHookInput,
  and,
  contentIncludes,
  contentMatches,
  contentPattern,
  evaluateReminderHook,
  not,
  or,
  outputMatches,
  toolCall,
  toolCallCount,
  toolFailed,
} from '@deepagents/experimental/coding-agent-reminders';

test('package declares classifier runtime dependencies directly', async () => {
  const packageJson = z
    .object({ dependencies: z.record(z.string(), z.string()).optional() })
    .parse(
      JSON.parse(
        await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
      ),
    );

  assert.equal(packageJson.dependencies?.['tiny-tfidf'], '^1.0.0');
});

test('raw hook API omits predicates that require external session enrichment', () => {
  for (const name of [
    'everyNTurns',
    'first',
    'firstN',
    'afterTurn',
    'elapsedExceeds',
    'usageExceeds',
  ]) {
    assert.equal(name in reminderApi, false, `${name} must not be exported`);
  }
});

test('content predicates inspect Claude prompt text', async () => {
  const ctx: ClaudeHookInput = {
    hook_event_name: 'UserPromptSubmit',
    prompt: 'Fix the failing database migration',
  };

  assert.equal(await contentIncludes(['database'])(ctx), true);
  assert.equal(await contentPattern(/\bfailing\b/i)(ctx), true);
  assert.equal(
    await contentMatches(['schema migration failure'], { threshold: 0 })(ctx),
    true,
  );
});

test('combinators preserve DeepAgents short-circuit semantics', async () => {
  const ctx: ClaudeHookInput = { hook_event_name: 'UserPromptSubmit' };
  let reached = false;

  assert.equal(
    await and(
      () => false,
      () => {
        reached = true;
        return true;
      },
    )(ctx),
    false,
  );
  assert.equal(reached, false);
  assert.equal(
    await or(
      () => false,
      () => true,
    )(ctx),
    true,
  );
  assert.equal(await not(() => true)(ctx), false);
});

test('tool predicates inspect the current Claude tool event', async () => {
  const success: ClaudeHookInput = {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_output: 'Error: permission denied',
  };
  const failure: ClaudeHookInput = {
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_output: 'permission denied',
  };

  assert.equal(
    await toolCall({
      name: 'Bash',
      output: (output) => String(output).includes('permission denied'),
    })(success),
    true,
  );
  assert.equal(await toolFailed('Bash')(failure), true);
  assert.equal(await toolCallCount('Bash', { eq: 1 })(success), true);
});

test('tool predicates inspect every call in a PostToolBatch fixture', async () => {
  const batch: ClaudeHookInput = {
    hook_event_name: 'PostToolBatch',
    tool_calls: [
      {
        tool_name: 'Read',
        tool_input: { file_path: '/tmp/a.ts' },
        tool_use_id: 'toolu_read',
        tool_response: 'alpha',
      },
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_use_id: 'toolu_bash_1',
        tool_response: 'first passed',
      },
      {
        tool_name: 'Bash',
        tool_input: { command: 'npm run lint' },
        tool_use_id: 'toolu_bash_2',
        tool_response: 'second passed',
      },
    ],
  };

  assert.equal(await toolCallCount('Bash', { eq: 2 })(batch), true);
  assert.equal(
    await toolCall({
      name: 'Read',
      input: (input) => isRecord(input) && input.file_path === '/tmp/a.ts',
      output: (output) => output === 'alpha',
    })(batch),
    true,
  );
  assert.equal(await outputMatches(/second passed/)(batch), true);
});

test('a matching guard denies with its rule id as a [guard:<id>] marker before its reason, ahead of reminders', async () => {
  const output = await evaluateReminderHook(
    {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'unsafe-command' },
    },
    {
      guards: [
        {
          id: 'test-guard',
          when: toolCall({
            name: 'Bash',
            input: (input) =>
              typeof input === 'object' &&
              input !== null &&
              'command' in input &&
              input.command === 'unsafe-command',
          }),
          deny: 'Blocked by test policy.',
        },
      ],
      reminders: [
        {
          id: 'unused',
          target: 'tool-result',
          events: ['PreToolUse'],
          when: () => true,
          message: 'should not be emitted',
        },
      ],
    },
  );

  assert.deepEqual(output, {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: '[guard:test-guard]\nBlocked by test policy.',
    },
  });
});

test('a throwing guard predicate denies the tool call with its [guard:<id>] marker instead of failing open', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const output = await evaluateReminderHook(
    {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'unsafe-command' },
    },
    {
      reminders: [],
      guards: [
        {
          id: 'throws',
          when: () => {
            throw new Error('broken predicate');
          },
          deny: 'unused',
        },
      ],
    },
  );

  assert.deepEqual(output, {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        '[guard:throws]\nGuard "throws" failed to evaluate; denying by default.',
    },
  });
});

test('Stop feedback does not fire again while a stop hook continuation is active', async () => {
  const config = {
    guards: [],
    reminders: [
      {
        id: 'verify-before-stop',
        target: 'stop-feedback' as const,
        events: ['Stop' as const],
        when: () => true,
        message: 'Verify before stopping.',
      },
    ],
  };

  assert.deepEqual(
    await evaluateReminderHook(
      { hook_event_name: 'Stop', stop_hook_active: false },
      config,
    ),
    {
      hookSpecificOutput: {
        hookEventName: 'Stop',
        additionalContext:
          '[stop-feedback:verify-before-stop]\nVerify before stopping.',
      },
    },
  );
  assert.equal(
    await evaluateReminderHook(
      { hook_event_name: 'Stop', stop_hook_active: true },
      config,
    ),
    undefined,
  );
});

test('a rule with continuedStops once fires on a continued stop when the chain holds only feedback of other rules', async () => {
  await using dir = await new TemporaryFiles().directory('reminders-');
  const transcriptPath = join(dir.path, 'session.jsonl');
  await writeFile(
    transcriptPath,
    [
      {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'Ship the fix.' },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Which option do you want?' }],
        },
      },
      {
        type: 'attachment',
        attachment: {
          type: 'hook_additional_context',
          content: ['[stop-feedback:ask-in-the-tool]\nAsk in the tool.'],
          hookName: 'Stop',
          hookEvent: 'Stop',
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Safe to close.' }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const output = await evaluateReminderHook(
    {
      hook_event_name: 'Stop',
      stop_hook_active: true,
      transcript_path: transcriptPath,
    },
    {
      guards: [],
      reminders: [
        {
          id: 'close-claim',
          target: 'stop-feedback',
          events: ['Stop'],
          when: () => true,
          message: 'Prove the close claim.',
          continuedStops: 'once',
        },
      ],
    },
  );

  assert.deepEqual(output, {
    hookSpecificOutput: {
      hookEventName: 'Stop',
      additionalContext: '[stop-feedback:close-claim]\nProve the close claim.',
    },
  });
});

test('a rule with continuedStops once does not fire twice in one chain', async () => {
  await using dir = await new TemporaryFiles().directory('reminders-');
  const transcriptPath = join(dir.path, 'session.jsonl');
  await writeFile(
    transcriptPath,
    [
      {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'Ship the fix.' },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done.' }],
        },
      },
      {
        type: 'attachment',
        attachment: {
          type: 'hook_additional_context',
          content: [
            '[stop-feedback:ask-in-the-tool]\nAsk in the tool.\n\n[stop-feedback:close-claim]\nProve the close claim.',
          ],
          hookName: 'Stop',
          hookEvent: 'Stop',
        },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Safe to close.' }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const output = await evaluateReminderHook(
    {
      hook_event_name: 'Stop',
      stop_hook_active: true,
      transcript_path: transcriptPath,
    },
    {
      guards: [],
      reminders: [
        {
          id: 'close-claim',
          target: 'stop-feedback',
          events: ['Stop'],
          when: () => true,
          message: 'Prove the close claim.',
          continuedStops: 'once',
        },
      ],
    },
  );

  assert.equal(output, undefined);
});

test('a rule without continuedStops still skips a continued stop', async () => {
  await using dir = await new TemporaryFiles().directory('reminders-');
  const transcriptPath = join(dir.path, 'session.jsonl');
  await writeFile(
    transcriptPath,
    [
      {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'Ship the fix.' },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Safe to close.' }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const output = await evaluateReminderHook(
    {
      hook_event_name: 'Stop',
      stop_hook_active: true,
      transcript_path: transcriptPath,
    },
    {
      guards: [],
      reminders: [
        {
          id: 'verify-before-stop',
          target: 'stop-feedback',
          events: ['Stop'],
          when: () => true,
          message: 'Verify before stopping.',
        },
      ],
    },
  );

  assert.equal(output, undefined);
});

test('a rule with continuedStops once fires again after a new human turn', async () => {
  await using dir = await new TemporaryFiles().directory('reminders-');
  const transcriptPath = join(dir.path, 'session.jsonl');
  await writeFile(
    transcriptPath,
    [
      {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'Ship the fix.' },
      },
      {
        type: 'attachment',
        attachment: {
          type: 'hook_additional_context',
          content: ['[stop-feedback:close-claim]\nProve the close claim.'],
          hookName: 'Stop',
          hookEvent: 'Stop',
        },
      },
      {
        type: 'user',
        origin: { kind: 'human' },
        message: { role: 'user', content: 'Now the docs.' },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Safe to close.' }],
        },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n') + '\n',
  );

  const output = await evaluateReminderHook(
    {
      hook_event_name: 'Stop',
      stop_hook_active: true,
      transcript_path: transcriptPath,
    },
    {
      guards: [],
      reminders: [
        {
          id: 'close-claim',
          target: 'stop-feedback',
          events: ['Stop'],
          when: () => true,
          message: 'Prove the close claim.',
          continuedStops: 'once',
        },
      ],
    },
  );

  assert.deepEqual(output, {
    hookSpecificOutput: {
      hookEventName: 'Stop',
      additionalContext: '[stop-feedback:close-claim]\nProve the close claim.',
    },
  });
});

test('a rule with continuedStops once does not fire when the transcript cannot be read', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  await using dir = await new TemporaryFiles().directory('reminders-');

  const output = await evaluateReminderHook(
    {
      hook_event_name: 'Stop',
      stop_hook_active: true,
      transcript_path: join(dir.path, 'missing.jsonl'),
    },
    {
      guards: [],
      reminders: [
        {
          id: 'close-claim',
          target: 'stop-feedback',
          events: ['Stop'],
          when: () => true,
          message: 'Prove the close claim.',
          continuedStops: 'once',
        },
      ],
    },
  );

  assert.equal(output, undefined);
});

test('guards are only evaluated for PreToolUse', async () => {
  let evaluated = false;
  const output = await evaluateReminderHook(
    { hook_event_name: 'UserPromptSubmit', prompt: 'hello' },
    {
      reminders: [],
      guards: [
        {
          id: 'tool-policy',
          when: () => {
            evaluated = true;
            return true;
          },
          deny: 'blocked',
        },
      ],
    },
  );

  assert.equal(evaluated, false);
  assert.equal(output, undefined);
});
