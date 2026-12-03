import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ClaudeCodeAdapter,
  ClaudeCodeSession,
  claudeCodeAnswers,
  claudeCodeInterrupts,
  claudeCodeLoadedSkills,
  claudeCodePrompts,
  claudeCodeToolDenials,
} from '@deepagents/trajectory';

const SESSION = '7f1c2a90-0000-4000-8000-000000000041';

test('a PreToolUse hook that denies a call is a hook tool denial with its event, tool and reason', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Bash',
      { command: 'git add -A' },
      {
        text: 'PreToolUse:Bash hook error: Blocked git add, git commit. Stage only in the command that commits.',
        toolDenialKind: 'permission-rule',
        permissionDecision: {
          decision: 'reject',
          source: 'hook',
          reasonType: 'hook',
          reasonCode: 'hook:PreToolUse',
        },
      },
    ),
  ]);

  const denials = claudeCodeToolDenials(await read(transcript));

  assert.deepEqual(denials, [
    {
      kind: 'hook',
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      tool: 'Bash',
      event: 'PreToolUse',
      reason:
        'Blocked git add, git commit. Stage only in the command that commits.',
    },
  ]);
});

void test.each(
  [
    {
      name: "a call denied by don't ask mode is a permission denial whose decision names the mode",
      text: "Permission to use Bash has been denied because Claude Code is running in don't ask mode.",
      toolDenialKind: 'permission-rule',
      permissionDecision: {
        decision: 'reject',
        source: 'config',
        reasonType: 'mode',
        reasonCode: 'mode:dontAsk',
      },
    },
    {
      name: 'a call the auto mode classifier blocks is a permission denial whose decision names its category',
      text: 'Permission for this action was denied by the Claude Code auto mode classifier. Reason: [Destructive or Unwanted Actions].',
      toolDenialKind: 'automode-blocked',
      permissionDecision: {
        decision: 'reject',
        source: 'config',
        reasonType: 'classifier',
        reasonCode: 'classifier:auto-mode',
        classifierCategory: 'destructive_or_unwanted_actions',
      },
    },
    {
      name: 'a call denied by a settings rule is a permission denial whose decision names the rule source',
      text: 'Permission to use Bash with command rm -rf build has been denied.',
      toolDenialKind: 'permission-rule',
      permissionDecision: {
        decision: 'reject',
        source: 'config',
        reasonType: 'rule',
        ruleSource: 'userSettings',
        reasonCode: 'rule:userSettings',
      },
    },
    {
      name: 'a call the user rejects at the prompt is a permission denial with no decision',
      text: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
      toolDenialKind: 'user-rejected',
      toolUseResult: 'User rejected tool use',
      permissionDecision: undefined,
    },
  ],
  ({ name, text, toolDenialKind, toolUseResult, permissionDecision }) =>
    test(name, async () => {
      await using dir = await new TemporaryFiles().directory('trajectory-');
      const transcript = await session(dir.path, [
        ...call(
          'toolu-1',
          'Bash',
          { command: 'rm -rf build' },
          {
            text,
            toolDenialKind,
            toolUseResult,
            permissionDecision,
          },
        ),
      ]);

      const denials = claudeCodeToolDenials(await read(transcript));

      assert.deepEqual(denials, [
        {
          kind: 'permission',
          trajectoryId: SESSION,
          stepId: 2,
          toolCallId: 'toolu-1',
          tool: 'Bash',
          denialKind: toolDenialKind,
          ...(permissionDecision ? { decision: permissionDecision } : {}),
          message: text,
        },
      ]);
    }),
);

test('a call that succeeds is no tool denial, though its permission decision is kept', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Bash',
      { command: 'ls' },
      {
        text: 'README.md',
        permissionDecision: {
          decision: 'accept',
          source: 'config',
          reasonType: 'classifier',
        },
      },
    ),
  ]);

  const denials = claudeCodeToolDenials(await read(transcript));

  assert.deepEqual(denials, []);
});

test('an Esc during a reply is an interrupt during the response, and a rejected call then Esc is a denial and an interrupt during tool use', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const transcript = await session(dir.path, [
    reply('msg-reply-1', 'Let me look at the'),
    interrupt('[Request interrupted by user]', {
      rowSource: 'harness',
      interruptedMessageId: 'msg-reply-1',
    }),
    typed('use the other file', { uuid: 'u-typed-2' }),
    ...call(
      'toolu-1',
      'Edit',
      { file_path: '/work/a.ts' },
      {
        text: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
        toolDenialKind: 'user-rejected',
        toolUseResult: 'User rejected tool use',
      },
    ),
    interrupt('[Request interrupted by user for tool use]', {
      rowSource: 'harness',
    }),
  ]);

  const trajectory = await read(transcript);

  assert.deepEqual(claudeCodeInterrupts(trajectory), [
    { trajectoryId: SESSION, stepId: 3, during: 'response' },
    { trajectoryId: SESSION, stepId: 6, during: 'tool_use' },
  ]);
  assert.deepEqual(
    claudeCodeToolDenials(trajectory).map(({ kind, stepId }) => ({
      kind,
      stepId,
    })),
    [{ kind: 'permission', stepId: 5 }],
  );
});

test('a typed prompt that quotes the interrupt sentence is no interrupt', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const transcript = await session(dir.path, [
    typed('[Request interrupted by user]', { uuid: 'u-typed-2' }),
  ]);

  const interrupts = claudeCodeInterrupts(await read(transcript));

  assert.deepEqual(interrupts, []);
});

test('an answered AskUserQuestion is an answer with each question, its answer and the notes the user added, in question order', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const questions = [
    {
      question: 'Where does neveragain go on GitHub?',
      header: 'Remote',
      options: [{ label: 'No remote yet', description: 'Keep it local.' }],
      multiSelect: false,
    },
    {
      question: 'What goes in neveragain first?',
      header: 'First parts',
      options: [{ label: 'Libraries only', description: 'Packages only.' }],
      multiSelect: true,
    },
  ];
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'AskUserQuestion',
      { questions },
      {
        text: 'The user answered: "Where does neveragain go on GitHub?"="No remote yet", "What goes in neveragain first?"="Libraries only, this is not a web app".',
        toolUseResult: {
          questions,
          answers: {
            'What goes in neveragain first?':
              'Libraries only, this is not a web app',
            'Where does neveragain go on GitHub?': 'No remote yet',
          },
          annotations: {
            'Where does neveragain go on GitHub?': {
              preview: 'origin: none',
              notes: 'add one after the first release',
            },
          },
        },
      },
    ),
  ]);

  const answers = claudeCodeAnswers(await read(transcript));

  assert.deepEqual(answers, [
    {
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      answers: [
        {
          question: 'Where does neveragain go on GitHub?',
          answer: 'No remote yet',
          notes: 'add one after the first release',
        },
        {
          question: 'What goes in neveragain first?',
          answer: 'Libraries only, this is not a web app',
        },
      ],
    },
  ]);
});

test('what the user typed is a prompt in one of three forms: typed text without its pasted blocks, a slash command, a ! bash command', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const transcript = await session(dir.path, [
    typed(
      'I am answering him\n\n\n<pasted_content id="d6f6">\nHey, see this from my side.\n</pasted_content id="d6f6">\n\nkeep it short',
      { uuid: 'u-typed-2' },
    ),
    typed(
      '<command-name>/reload-skills</command-name>\n            <command-message>reload-skills</command-message>\n            <command-args></command-args>',
      { uuid: 'u-command-1', origin: undefined },
    ),
    typed(
      '<command-message>wait-what</command-message>\n<command-name>/wait-what</command-name>\n<command-args>the last reply</command-args>',
      { uuid: 'u-command-2' },
    ),
    typed('<bash-input>brew upgrade llama.cpp</bash-input>', {
      uuid: 'u-bash-1',
      origin: undefined,
    }),
    {
      parentUuid: 'u-bash-1',
      isSidechain: false,
      type: 'attachment',
      attachment: {
        type: 'queued_command',
        prompt: 'use the other file',
        commandMode: 'prompt',
        origin: { kind: 'human' },
      },
      uuid: 'u-queued-1',
      timestamp: '2026-12-03T10:00:05.000Z',
      cwd: '/work',
      sessionId: SESSION,
      version: '2.1.335',
    },
  ]);

  const prompts = claudeCodePrompts(await read(transcript));

  assert.deepEqual(prompts, [
    {
      form: 'typed',
      trajectoryId: SESSION,
      stepId: 1,
      text: 'do the work',
      pasted: [],
    },
    {
      form: 'typed',
      trajectoryId: SESSION,
      stepId: 2,
      text: 'I am answering him\n\n\n\n\nkeep it short',
      pasted: ['Hey, see this from my side.'],
    },
    {
      form: 'command',
      trajectoryId: SESSION,
      stepId: 3,
      text: '/reload-skills',
      name: '/reload-skills',
      args: '',
    },
    {
      form: 'command',
      trajectoryId: SESSION,
      stepId: 4,
      text: '/wait-what the last reply',
      name: '/wait-what',
      args: 'the last reply',
    },
    {
      form: 'bash',
      trajectoryId: SESSION,
      stepId: 5,
      text: 'brew upgrade llama.cpp',
    },
    {
      form: 'typed',
      trajectoryId: SESSION,
      stepId: 6,
      text: 'use the other file',
      pasted: [],
    },
  ]);
});

test('rows the user did not type are no prompt: bash output, an interrupt, a headless prompt, and what a plugin, a peer or a task notification sent', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const transcript = await session(dir.path, [
    typed('<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>', {
      uuid: 'u-stdout',
      origin: undefined,
    }),
    interrupt('[Request interrupted by user]', { rowSource: 'harness' }),
    typed('summarise the repo', {
      uuid: 'u-sdk',
      origin: undefined,
      promptSource: 'sdk',
    }),
    typed(
      '<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>',
      { uuid: 'u-plugin', origin: { kind: 'plugin' } },
    ),
    typed('Another Claude session sent a message: hello', {
      uuid: 'u-peer',
      origin: { kind: 'peer' },
      isMeta: true,
    }),
    typed('<task-notification>done</task-notification>', {
      uuid: 'u-task',
      origin: { kind: 'task-notification' },
    }),
  ]);

  const prompts = claudeCodePrompts(await read(transcript));

  assert.deepEqual(
    prompts.map(({ stepId, form }) => ({ stepId, form })),
    [{ stepId: 1, form: 'typed' }],
  );
});

test('a skill loads through the Skill tool, named by the call and linked to it, or through a slash command the user typed, named by the command; each on the step that holds its body', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const body = (directory: string, fields: Record<string, unknown>) =>
    typed(`Base directory for this skill: ${directory}\n\n# The skill`, {
      origin: undefined,
      isMeta: true,
      ...fields,
    });
  const transcript = await session(dir.path, [
    ...call(
      'toolu-skill',
      'Skill',
      { skill: 'coding:remove-code', args: 'the old reader' },
      {
        text: 'Launching skill: coding:remove-code',
        toolUseResult: { success: true, commandName: 'coding:remove-code' },
      },
    ),
    body('/plugins/coding/skills/remove-code', {
      uuid: 'u-body-1',
      sourceToolUseID: 'toolu-skill',
    }),
    typed(
      '<command-message>wait-what</command-message>\n<command-name>/wait-what</command-name>',
      { uuid: 'u-command' },
    ),
    body('/home/skills/wait-what', { uuid: 'u-body-2' }),
  ]);

  const skills = claudeCodeLoadedSkills(await read(transcript));

  assert.deepEqual(skills, [
    {
      trajectoryId: SESSION,
      stepId: 3,
      name: 'coding:remove-code',
      skillFile: '/plugins/coding/skills/remove-code/SKILL.md',
      toolCallId: 'toolu-skill',
    },
    {
      trajectoryId: SESSION,
      stepId: 5,
      name: 'wait-what',
      skillFile: '/home/skills/wait-what/SKILL.md',
    },
  ]);
});

async function read(transcript: string) {
  const { trajectory } = await new ClaudeCodeAdapter().read(
    ClaudeCodeSession.fromTranscriptPath(transcript),
  );
  return trajectory;
}

/** A main transcript that opens with a typed prompt, then holds the entries given. */
async function session(root: string, entries: Record<string, unknown>[]) {
  const transcript = join(root, `${SESSION}.jsonl`);
  await writeFile(transcript, jsonl([typed('do the work'), ...entries]));
  return transcript;
}

function jsonl(entries: Record<string, unknown>[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
}

function typed(text: string, overrides: Record<string, unknown> = {}) {
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: text },
    uuid: 'u-typed-1',
    timestamp: '2026-12-03T10:00:00.000Z',
    origin: { kind: 'human' },
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
    ...overrides,
  };
}

/** An assistant text reply, as Claude Code writes it. */
function reply(id: string, text: string) {
  return {
    parentUuid: 'u-typed-1',
    isSidechain: false,
    type: 'assistant',
    message: {
      model: 'claude-opus-5-5',
      id,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
      stop_reason: null,
    },
    uuid: `u-${id}`,
    timestamp: '2026-12-03T10:00:01.000Z',
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
  };
}

/** The user row Claude Code writes when the user stops it: a text block with no origin. */
function interrupt(text: string, fields: Record<string, unknown>) {
  return {
    parentUuid: 'u-typed-1',
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    uuid: `u-interrupt-${text.length}`,
    timestamp: '2026-12-03T10:00:03.000Z',
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
    ...fields,
  };
}

/**
 * One tool call as Claude Code 2.1.335 writes it: the assistant's tool_use
 * entry, then the user entry with its result. A refused call's result is an
 * error whose `toolUseResult` is `Error: <text>`, with Claude Code's
 * `toolDenialKind` and `permissionDecision` beside it.
 */
function call(
  id: string,
  name: string,
  input: Record<string, unknown>,
  result: {
    text: string;
    isError?: boolean;
    toolUseResult?: unknown;
    toolDenialKind?: string;
    permissionDecision?: Record<string, unknown>;
  },
): Record<string, unknown>[] {
  const common = {
    isSidechain: false,
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
  };
  const refused = result.toolDenialKind !== undefined;
  return [
    {
      ...common,
      parentUuid: 'u-typed-1',
      type: 'assistant',
      message: {
        model: 'claude-opus-5-5',
        id: `msg-${id}`,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'tool_use', id, name, input }],
        stop_reason: 'tool_use',
      },
      uuid: `u-call-${id}`,
      timestamp: '2026-12-03T10:00:01.000Z',
    },
    {
      ...common,
      parentUuid: `u-call-${id}`,
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: id,
            type: 'tool_result',
            content: result.text,
            is_error: result.isError ?? refused,
          },
        ],
      },
      uuid: `u-result-${id}`,
      timestamp: '2026-12-03T10:00:02.000Z',
      toolUseResult:
        result.toolUseResult ??
        (refused ? `Error: ${result.text}` : result.text),
      ...(refused ? { toolDenialKind: result.toolDenialKind } : {}),
      ...(result.permissionDecision
        ? { permissionDecision: result.permissionDecision }
        : {}),
      sourceToolAssistantUUID: `u-call-${id}`,
    },
  ];
}
