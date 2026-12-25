import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  ClaudeCodeStore,
  CodexStore,
  type Listing,
  type Store,
  claudeCodeAnswers,
  claudeCodeInterrupts,
  claudeCodePrompts,
  claudeCodeToolDenials,
  codexInterrupts,
  codexPrompts,
} from '@deepagents/trajectory';

const SESSION = '7f1c2a90-0000-4000-8000-000000000051';
const HEADLESS = '7f1c2a90-0000-4000-8000-000000000052';
const THREAD = '01a1c0a0-17fa-7391-bf50-b4ae0fb14951';
const CHILD = '01a1c0a0-17fa-7391-bf50-b4ae0fb14952';
const EXEC = '01a1c0a0-17fa-7391-bf50-b4ae0fb14953';
const SINCE = new Date('2026-01-01T00:00:00Z');

test('ClaudeCodeStore lists each session as a Store listing, its id and its transcript mtime as changed, newest first, and its sessionInfo gives its cwd and headless for sdk-cli only', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const typing = await transcript(dir.path, '-work-one', SESSION, [
    typed('do the work', { cwd: '/work/one', entrypoint: 'cli' }),
  ]);
  const scripted = await transcript(dir.path, '-work-two', HEADLESS, [
    typed('do the work', {
      cwd: '/work/two',
      entrypoint: 'sdk-cli',
      sessionId: HEADLESS,
    }),
  ]);
  await touch(typing, '2026-12-01T10:00:00.000Z');
  await touch(scripted, '2026-12-02T10:00:00.000Z');
  const store: Store<unknown> = new ClaudeCodeStore({ root: dir.path });

  const listings = await Array.fromAsync(
    store.sessions({ since: SINCE }),
    async (listing) => ({
      listing: withoutSession(listing),
      info: await store.sessionInfo(listing),
    }),
  );

  assert.deepEqual(listings, [
    {
      listing: { id: HEADLESS, changed: new Date('2026-12-02T10:00:00.000Z') },
      info: { cwd: '/work/two', headless: true },
    },
    {
      listing: { id: SESSION, changed: new Date('2026-12-01T10:00:00.000Z') },
      info: { cwd: '/work/one', headless: false },
    },
  ]);
});

test('CodexStore lists each root thread as a Store listing, its id and changed as the newest rollout of the thread and its subagents, which orders the list, and its sessionInfo gives the root session_meta cwd and headless for exec only', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const parent = await rollout(
    dir.path,
    THREAD,
    meta(THREAD, { cwd: '/work/cli', source: 'cli' }),
  );
  const child = await rollout(
    dir.path,
    CHILD,
    meta(CHILD, {
      cwd: '/work/cli',
      source: { subagent: { other: 'worker' } },
      parent: THREAD,
    }),
  );
  const exec = await rollout(
    dir.path,
    EXEC,
    meta(EXEC, { cwd: '/work/exec', source: 'exec' }),
  );
  await touch(parent, '2026-12-01T10:00:00.000Z');
  await touch(exec, '2026-12-02T10:00:00.000Z');
  await touch(child, '2026-12-03T10:00:00.000Z');
  const store: Store<unknown> = new CodexStore({ root: dir.path });

  const listings = await Array.fromAsync(
    store.sessions({ since: SINCE }),
    async (listing) => ({
      listing: withoutSession(listing),
      info: await store.sessionInfo(listing),
    }),
  );

  assert.deepEqual(listings, [
    {
      listing: { id: THREAD, changed: new Date('2026-12-03T10:00:00.000Z') },
      info: { cwd: '/work/cli', headless: false },
    },
    {
      listing: { id: EXEC, changed: new Date('2026-12-02T10:00:00.000Z') },
      info: { cwd: '/work/exec', headless: true },
    },
  ]);
});

test('CodexStore.sessionInfo of a root thread whose session_meta records no source gives its cwd and no headless', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const line = meta(THREAD, { cwd: '/work/old', source: undefined }).at(0);
  await rollout(dir.path, THREAD, [line ?? {}]);
  const store = new CodexStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);

  const info = await store.sessionInfo(listing);

  assert.deepEqual(info, { cwd: '/work/old' });
});

test('CodexStore.sessionInfo of a thread whose rollout was deleted after its listing rejects with ENOENT', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await rollout(
    dir.path,
    THREAD,
    meta(THREAD, { cwd: '/work', source: 'cli' }),
  );
  const store = new CodexStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  await rm(path);

  const info = store.sessionInfo(listing);

  await assert.rejects(info, { code: 'ENOENT', path });
});

test("Claude Code's facts give each interrupt, hook and permission denial with the text the agent read, answer and prompt in types that name no agent", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const questions = [
    {
      question: 'Which file?',
      header: 'File',
      options: [{ label: 'a.ts', description: 'The first.' }],
      multiSelect: false,
    },
  ];
  await transcript(dir.path, '-work', SESSION, [
    typed('do the work'),
    ...call(
      'toolu-1',
      'Bash',
      { command: 'git add -A' },
      {
        text: 'PreToolUse:Bash hook error: Stage only in the command that commits.',
        toolDenialKind: 'permission-rule',
        permissionDecision: {
          decision: 'reject',
          source: 'hook',
          reasonType: 'hook',
          reasonCode: 'hook:PreToolUse',
        },
      },
    ),
    ...call(
      'toolu-2',
      'Edit',
      { file_path: '/work/a.ts' },
      {
        text: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
        toolDenialKind: 'user-rejected',
        toolUseResult: 'User rejected tool use',
      },
    ),
    interrupt('[Request interrupted by user for tool use]'),
    ...call(
      'toolu-3',
      'AskUserQuestion',
      { questions },
      {
        text: 'The user answered: "Which file?"="a.ts".',
        toolUseResult: {
          questions,
          answers: { 'Which file?': 'a.ts' },
          annotations: { 'Which file?': { notes: 'the first one' } },
        },
      },
    ),
    typed(
      '<command-name>/reload-skills</command-name>\n<command-message>reload-skills</command-message>\n<command-args></command-args>',
      { uuid: 'u-command-1', origin: undefined },
    ),
    typed('<bash-input>npm test</bash-input>', {
      uuid: 'u-bash-1',
      origin: undefined,
    }),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const { facts } = store.adapter;

  assert.deepEqual(facts.interrupts(trajectory), [
    { trajectoryId: SESSION, stepId: 4 },
  ]);
  assert.deepEqual(facts.toolDenials(trajectory), [
    {
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      tool: 'Bash',
      kind: 'refused',
      by: 'hook',
      reason: 'Stage only in the command that commits.',
    },
    {
      trajectoryId: SESSION,
      stepId: 3,
      toolCallId: 'toolu-2',
      tool: 'Edit',
      kind: 'refused',
      by: 'user',
      reason:
        "The user doesn't want to proceed with this tool use. The tool use was rejected.",
    },
  ]);
  assert.deepEqual(facts.answers(trajectory), [
    {
      trajectoryId: SESSION,
      stepId: 5,
      answers: [
        { question: 'Which file?', answer: 'a.ts', notes: 'the first one' },
      ],
    },
  ]);
  assert.deepEqual(facts.prompts(trajectory), [
    { trajectoryId: SESSION, stepId: 1, form: 'typed', text: 'do the work' },
    {
      trajectoryId: SESSION,
      stepId: 6,
      form: 'command',
      text: '/reload-skills',
    },
    { trajectoryId: SESSION, stepId: 7, form: 'bash', text: 'npm test' },
  ]);
  assert.deepEqual(
    [
      facts.interrupts(trajectory),
      facts.toolDenials(trajectory),
      facts.answers(trajectory),
      facts.prompts(trajectory),
    ].map((found) => found.length),
    [
      claudeCodeInterrupts(trajectory),
      claudeCodeToolDenials(trajectory),
      claudeCodeAnswers(trajectory),
      claudeCodePrompts(trajectory),
    ].map((found) => found.length),
  );
});

test("Codex's facts give each interrupt and typed prompt its readers find, and no tool denial or answer, which Codex does not record", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, THREAD, [
    ...meta(THREAD, { cwd: '/work', source: 'cli' }),
    typedMessage('m-user-1', 'turn-1', 'fix the failing test'),
    {
      timestamp: '2026-11-20T10:00:05.000Z',
      type: 'event_msg',
      payload: {
        type: 'turn_aborted',
        turn_id: 'turn-1',
        reason: 'interrupted',
      },
    },
    typedMessage('m-user-2', 'turn-2', 'use the other file'),
  ]);
  const store = new CodexStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const { facts } = store.adapter;

  const interrupts = codexInterrupts(trajectory);
  assert.equal(interrupts.length, 1);
  assert.deepEqual(
    facts.interrupts(trajectory),
    interrupts.map(({ trajectoryId, stepId }) => ({ trajectoryId, stepId })),
  );
  assert.deepEqual(facts.prompts(trajectory), [
    {
      trajectoryId: THREAD,
      stepId: codexPrompts(trajectory)[0]?.stepId,
      form: 'typed',
      text: 'fix the failing test',
    },
    {
      trajectoryId: THREAD,
      stepId: codexPrompts(trajectory)[1]?.stepId,
      form: 'typed',
      text: 'use the other file',
    },
  ]);
  assert.deepEqual(facts.toolDenials(trajectory), []);
  assert.deepEqual(facts.answers(trajectory), []);
});

test("Claude Code's toolCalls fact gives each call of the session and its subagents in transcript order, with the result text, error flag and the time its result came back, and a call with no result as unreturned", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const unanswered = call(
    'toolu-4',
    'Bash',
    { command: 'sleep 600' },
    {
      text: '',
    },
  ).at(0);
  assert.ok(unanswered);
  const refused = call(
    'toolu-2',
    'Bash',
    { command: 'git add -A' },
    {
      text: 'PreToolUse:Bash hook error: Stage only in the command that commits.',
      toolDenialKind: 'permission-rule',
    },
  );
  const refusedCall = refused.at(0);
  const refusedResult = refused.at(1);
  assert.ok(refusedCall);
  assert.ok(refusedResult);
  const agent = call(
    'toolu-3',
    'Agent',
    { prompt: 'read the docs' },
    { text: 'The docs name two packages.' },
  );
  const agentCall = agent.at(0);
  const agentResult = agent.at(1);
  assert.ok(agentCall);
  assert.ok(agentResult);
  const main = await transcript(dir.path, '-work', SESSION, [
    typed('do the work'),
    ...call(
      'toolu-1',
      'Bash',
      { command: 'npm test' },
      { text: 'ok 1 - passes' },
    ),
    refusedCall,
    // JSON drops an undefined key: this result line has no timestamp.
    { ...refusedResult, timestamp: undefined },
    agentCall,
    { ...agentResult, timestamp: 'not a time' },
    unanswered,
  ]);
  const subagents = join(dirname(main), SESSION, 'subagents');
  await mkdir(subagents, { recursive: true });
  await writeFile(
    join(subagents, 'agent-x1.jsonl'),
    call(
      'toolu-5',
      'Read',
      { file_path: '/work/README.md' },
      {
        text: '# Two packages',
      },
    )
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );
  await writeFile(
    join(subagents, 'agent-x1.meta.json'),
    JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu-3' }),
  );
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const calls = store.adapter.facts.toolCalls(trajectory);

  const at = '2026-12-03T10:00:01.000Z';
  const returnedAt = '2026-12-03T10:00:02.000Z';
  assert.deepEqual(calls, [
    {
      kind: 'returned',
      trajectoryId: SESSION,
      stepId: 2,
      timestamp: at,
      toolCallId: 'toolu-1',
      tool: 'Bash',
      arguments: { command: 'npm test' },
      result: 'ok 1 - passes',
      isError: false,
      resultTimestamp: returnedAt,
    },
    {
      kind: 'returned',
      trajectoryId: SESSION,
      stepId: 3,
      timestamp: at,
      toolCallId: 'toolu-2',
      tool: 'Bash',
      arguments: { command: 'git add -A' },
      result:
        'PreToolUse:Bash hook error: Stage only in the command that commits.',
      isError: true,
    },
    {
      kind: 'returned',
      trajectoryId: SESSION,
      stepId: 4,
      timestamp: at,
      toolCallId: 'toolu-3',
      tool: 'Agent',
      arguments: { prompt: 'read the docs' },
      result: 'The docs name two packages.',
      isError: false,
    },
    {
      kind: 'unreturned',
      trajectoryId: SESSION,
      stepId: 5,
      timestamp: at,
      toolCallId: 'toolu-4',
      tool: 'Bash',
      arguments: { command: 'sleep 600' },
    },
    {
      kind: 'returned',
      trajectoryId: 'agent-x1',
      stepId: 1,
      timestamp: at,
      toolCallId: 'toolu-5',
      tool: 'Read',
      arguments: { file_path: '/work/README.md' },
      result: '# Two packages',
      isError: false,
      resultTimestamp: returnedAt,
    },
  ]);
});

test("Codex's toolCalls fact gives each call with its output, failed when the exit code says so, and the time the output came back, and a call with no output as unreturned", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const turn = { turn_id: 'turn-1' };
  const functionCall = (callId: string, command: string) => ({
    timestamp: '2026-11-20T10:00:02.000Z',
    type: 'response_item',
    payload: {
      type: 'function_call',
      id: `fc-${callId}`,
      call_id: callId,
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: command }),
      internal_chat_message_metadata_passthrough: turn,
    },
  });
  const output = (callId: string, text: string) => ({
    timestamp: '2026-11-20T10:00:03.000Z',
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      id: `fco-${callId}`,
      call_id: callId,
      output: text,
      internal_chat_message_metadata_passthrough: turn,
    },
  });
  await rollout(dir.path, THREAD, [
    ...meta(THREAD, { cwd: '/work', source: 'cli' }),
    typedMessage('m-user-1', 'turn-1', 'run the tests'),
    functionCall('call-pass', 'npm test'),
    output('call-pass', 'Process exited with code 0\nOutput:\nok 1'),
    functionCall('call-fail', 'npm run lint'),
    // JSON drops an undefined key: this output line has no timestamp.
    {
      ...output('call-fail', 'Process exited with code 1\nOutput:\n1 error'),
      timestamp: undefined,
    },
    functionCall('call-open', 'npm run build'),
  ]);
  const store = new CodexStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const calls = store.adapter.facts.toolCalls(trajectory);

  assert.deepEqual(
    calls.map((found) =>
      found.kind === 'returned'
        ? [
            found.toolCallId,
            found.arguments,
            found.result,
            found.isError,
            found.resultTimestamp,
          ]
        : [found.toolCallId, found.arguments],
    ),
    [
      [
        'call-pass',
        { cmd: 'npm test' },
        'Process exited with code 0\nOutput:\nok 1',
        false,
        '2026-11-20T10:00:03.000Z',
      ],
      [
        'call-fail',
        { cmd: 'npm run lint' },
        'Process exited with code 1\nOutput:\n1 error',
        true,
        undefined,
      ],
      ['call-open', { cmd: 'npm run build' }],
    ],
  );
  assert.deepEqual(
    new Set(calls.map(({ trajectoryId, tool }) => [trajectoryId, tool].join())),
    new Set([[THREAD, 'exec_command'].join()]),
  );
});

test('the toolCalls fact of both agents gives each call of one step the time of its own entry, and no time to a call whose entry has none', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const entry = (block: Record<string, unknown>, timestamp: string) => ({
    isSidechain: false,
    type: 'assistant',
    message: {
      model: 'claude-opus-5-5',
      id: 'msg-1',
      type: 'message',
      role: 'assistant',
      content: [block],
    },
    uuid: `u-${timestamp}`,
    timestamp,
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
  });
  const bash = (id: string) => ({
    type: 'tool_use',
    id,
    name: 'Bash',
    input: { command: 'ls' },
  });
  await transcript(dir.path, '-work', SESSION, [
    typed('do the work'),
    entry(
      { type: 'thinking', thinking: 'List them.' },
      '2026-12-03T22:30:57.519Z',
    ),
    entry(bash('toolu-1'), '2026-12-03T22:31:04.375Z'),
    entry(bash('toolu-2'), '2026-12-03T22:31:10.732Z'),
    entry(bash('toolu-3'), 'not a time'),
  ]);
  const line = (
    timestamp: string | undefined,
    payload: Record<string, unknown>,
  ) => ({ timestamp, type: 'response_item', payload });
  const functionCall = (callId: string) => ({
    type: 'function_call',
    id: `fc-${callId}`,
    call_id: callId,
    name: 'exec_command',
    arguments: '{}',
  });
  await rollout(dir.path, THREAD, [
    ...meta(THREAD, { cwd: '/work', source: 'cli' }),
    typedMessage('m-user-1', 'turn-1', 'do the work'),
    line('2026-11-20T10:02:00.120Z', {
      type: 'reasoning',
      id: 'rs-1',
      summary: [{ type: 'summary_text', text: 'Read both files.' }],
    }),
    line('2026-11-20T10:02:03.410Z', functionCall('call-1')),
    line('2026-11-20T10:02:05.870Z', functionCall('call-2')),
    // JSON drops an undefined key: this line has no timestamp.
    line(undefined, functionCall('call-3')),
  ]);
  const stores: Store<unknown>[] = [
    new ClaudeCodeStore({ root: dir.path }),
    new CodexStore({ root: dir.path }),
  ];

  const times = await Promise.all(
    stores.map(async (store) => {
      const listing = (
        await Array.fromAsync(store.sessions({ since: SINCE }))
      ).at(0);
      assert.ok(listing);
      const { trajectory } = await store.adapter.read(listing.session);
      return store.adapter.facts
        .toolCalls(trajectory)
        .map(({ stepId, toolCallId, timestamp }) => ({
          stepId,
          toolCallId,
          timestamp,
        }));
    }),
  );

  assert.deepEqual(times, [
    [
      {
        stepId: 2,
        toolCallId: 'toolu-1',
        timestamp: '2026-12-03T22:31:04.375Z',
      },
      {
        stepId: 2,
        toolCallId: 'toolu-2',
        timestamp: '2026-12-03T22:31:10.732Z',
      },
      { stepId: 2, toolCallId: 'toolu-3', timestamp: undefined },
    ],
    [
      {
        stepId: 2,
        toolCallId: 'call-1',
        timestamp: '2026-11-20T10:02:03.410Z',
      },
      {
        stepId: 2,
        toolCallId: 'call-2',
        timestamp: '2026-11-20T10:02:05.870Z',
      },
      { stepId: 2, toolCallId: 'call-3', timestamp: undefined },
    ],
  ]);
});

test('the toolDenials fact tells a refusal and who refused, or that the record names nobody, from an interrupted call, a cancelled call and a kind the package does not know', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const denied = (
    id: string,
    toolDenialKind: string,
    text: string,
    permissionDecision?: Record<string, unknown>,
  ) =>
    call(
      id,
      'Bash',
      { command: 'npm test' },
      {
        text,
        toolDenialKind,
        ...(permissionDecision ? { permissionDecision } : {}),
      },
    );
  await transcript(dir.path, '-work', SESSION, [
    typed('do the work'),
    ...denied(
      'toolu-hook',
      'permission-rule',
      'PreToolUse:Bash hook error: Run the tests with nx.',
      {
        decision: 'reject',
        source: 'hook',
        reasonType: 'hook',
        reasonCode: 'hook:PreToolUse',
      },
    ),
    ...denied(
      'toolu-rule',
      'permission-rule',
      'Permission to use Bash with command npm test has been denied.',
      {
        decision: 'reject',
        source: 'config',
        reasonType: 'rule',
        reasonCode: 'rule:userSettings',
        ruleSource: 'userSettings',
      },
    ),
    ...denied(
      'toolu-blocked',
      'automode-blocked',
      'Permission for this action was denied by the Claude Code auto mode classifier.',
    ),
    ...denied(
      'toolu-unavailable',
      'automode-unavailable',
      'The server-side auto mode classifier gave no verdict (error).',
    ),
    ...denied(
      'toolu-user',
      'user-rejected',
      "The user doesn't want to proceed with this tool use.",
    ),
    ...denied(
      'toolu-interrupted',
      'interrupted',
      "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]",
    ),
    ...denied(
      'toolu-cancelled',
      'cancelled',
      '[Tool call skipped: the turn paused before this call ran. Nothing refused it and it had no effects.]',
    ),
    ...denied('toolu-new', 'quota-exceeded', 'The quota is spent.'),
    ...denied(
      'toolu-unrecorded',
      'permission-rule',
      'Blocked npm test. User guardrail: run the tests with nx.',
    ),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const denials = store.adapter.facts.toolDenials(trajectory);

  const at = (stepId: number, toolCallId: string) => ({
    trajectoryId: SESSION,
    stepId,
    toolCallId,
    tool: 'Bash',
  });
  assert.deepEqual(denials, [
    {
      kind: 'refused',
      by: 'hook',
      ...at(2, 'toolu-hook'),
      reason: 'Run the tests with nx.',
    },
    {
      kind: 'refused',
      by: 'permission',
      ...at(3, 'toolu-rule'),
      reason: 'Permission to use Bash with command npm test has been denied.',
    },
    {
      kind: 'refused',
      by: 'auto-mode',
      ...at(4, 'toolu-blocked'),
      reason:
        'Permission for this action was denied by the Claude Code auto mode classifier.',
    },
    {
      kind: 'refused',
      by: 'auto-mode',
      ...at(5, 'toolu-unavailable'),
      reason: 'The server-side auto mode classifier gave no verdict (error).',
    },
    {
      kind: 'refused',
      by: 'user',
      ...at(6, 'toolu-user'),
      reason: "The user doesn't want to proceed with this tool use.",
    },
    {
      kind: 'interrupted',
      ...at(7, 'toolu-interrupted'),
      reason:
        "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown.]",
    },
    {
      kind: 'cancelled',
      ...at(8, 'toolu-cancelled'),
      reason:
        '[Tool call skipped: the turn paused before this call ran. Nothing refused it and it had no effects.]',
    },
    {
      kind: 'unrecognized',
      recorded: 'quota-exceeded',
      ...at(9, 'toolu-new'),
      reason: 'The quota is spent.',
    },
    {
      kind: 'refused',
      by: 'unrecorded',
      ...at(10, 'toolu-unrecorded'),
      reason: 'Blocked npm test. User guardrail: run the tests with nx.',
    },
  ]);
});

test("ClaudeCodeStore.memoryWrites gives each Write and Edit to the project's memory folder, and not a Read of it or a write elsewhere", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'projects', '-work', 'memory');
  const tabs = join(memory, 'tabs.md');
  await transcript(dir.path, '-work', SESSION, [
    typed('remember tabs'),
    ...call(
      'toolu-1',
      'Write',
      { file_path: tabs, content: 'Indent with tabs.\n' },
      {
        text: 'File created',
        toolUseResult: {
          type: 'create',
          filePath: tabs,
          content: 'Indent with tabs.\n',
          structuredPatch: [],
          originalFile: null,
        },
      },
    ),
    ...call(
      'toolu-2',
      'Edit',
      { file_path: tabs },
      {
        text: 'File edited',
        toolUseResult: {
          filePath: tabs,
          oldString: 'tabs',
          newString: 'two tabs',
          originalFile: 'Indent with tabs.\n',
          structuredPatch: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: ['-Indent with tabs.', '+Indent with two tabs.'],
            },
          ],
        },
      },
    ),
    ...call(
      'toolu-3',
      'Read',
      { file_path: tabs },
      { text: 'Indent with two tabs.', toolUseResult: { type: 'text' } },
    ),
    ...call(
      'toolu-4',
      'Write',
      { file_path: '/work/notes.md', content: 'not memory' },
      {
        text: 'File created',
        toolUseResult: {
          type: 'create',
          filePath: '/work/notes.md',
          content: 'not memory',
          structuredPatch: [],
          originalFile: null,
        },
      },
    ),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const { writes } = await store.memoryWrites(listing, trajectory);

  assert.deepEqual(writes, [
    {
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      path: tabs,
      kind: 'created',
      after: 'Indent with tabs.\n',
      before: null,
    },
    {
      trajectoryId: SESSION,
      stepId: 3,
      toolCallId: 'toolu-2',
      path: tabs,
      kind: 'edited',
      after: 'Indent with two tabs.\n',
      before: 'Indent with tabs.\n',
    },
  ]);
});

test('CodexStore.memoryWrites is empty: no Codex session writes a memory folder', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, THREAD, [
    ...meta(THREAD, { cwd: '/work', source: 'cli' }),
    typedMessage('m-user-1', 'turn-1', 'remember tabs'),
  ]);
  const store = new CodexStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const { writes } = await store.memoryWrites(listing, trajectory);

  assert.deepEqual(writes, []);
});

test('CodexStore.persistedOutputs is empty: Codex cuts a long output inside the rollout and saves no copy elsewhere', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, THREAD, [
    ...meta(THREAD, { cwd: '/work', source: 'cli' }),
    typedMessage('m-user-1', 'turn-1', 'run the build'),
  ]);
  const store = new CodexStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, { outputs: [], diagnostics: [] });
});

test('a consumer that holds a list of stores reads every session newest first, with its facts and memory writes, and names no agent', async () => {
  await using claudeHome = await new TemporaryFiles().directory('trajectory-');
  await using codexHome = await new TemporaryFiles().directory('trajectory-');
  const claudeTranscript = await transcript(claudeHome.path, '-work', SESSION, [
    typed('typed in claude code'),
  ]);
  const codexRollout = await rollout(codexHome.path, THREAD, [
    ...meta(THREAD, { cwd: '/work', source: 'cli' }),
    typedMessage('m-user-1', 'turn-1', 'typed in codex'),
  ]);
  await touch(codexRollout, '2026-12-01T10:00:00.000Z');
  await touch(claudeTranscript, '2026-12-02T10:00:00.000Z');
  const stores: Store<unknown>[] = [
    new CodexStore({ root: codexHome.path }),
    new ClaudeCodeStore({ root: claudeHome.path }),
  ];

  const sessions = await summarize(stores, SINCE);

  assert.deepEqual(sessions, [
    { id: SESSION, prompts: ['typed in claude code'], memoryWrites: 0 },
    { id: THREAD, prompts: ['typed in codex'], memoryWrites: 0 },
  ]);
});

/** A consumer's loop over the common contract: it imports no store or adapter class. */
async function summarize(stores: readonly Store<unknown>[], since: Date) {
  const listed = (
    await Promise.all(
      stores.map((store) =>
        Array.fromAsync(store.sessions({ since }), (listing) => ({
          store,
          listing,
        })),
      ),
    )
  ).flat();
  const summaries = [];
  for (const { store, listing } of listed.toSorted(
    (a, b) => b.listing.changed.getTime() - a.listing.changed.getTime(),
  )) {
    const { trajectory } = await store.adapter.read(listing.session);
    summaries.push({
      id: listing.id,
      prompts: store.adapter.facts.prompts(trajectory).map(({ text }) => text),
      memoryWrites: (await store.memoryWrites(listing, trajectory)).writes
        .length,
    });
  }
  return summaries;
}

/** Every field of a listing but its session object, so a field a listing gains shows in the assertion. */
function withoutSession<Session>(listing: Listing<Session>) {
  return Object.fromEntries(
    Object.entries(listing).filter(([key]) => key !== 'session'),
  );
}

/** Writes a main transcript where Claude Code keeps it: `<root>/projects/<project>/<id>.jsonl`. */
async function transcript(
  root: string,
  project: string,
  id: string,
  entries: Record<string, unknown>[],
): Promise<string> {
  const path = join(root, 'projects', project, `${id}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
  return path;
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

/** The user row Claude Code writes when the user stops it: a text block with no origin. */
function interrupt(text: string) {
  return {
    parentUuid: 'u-typed-1',
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    uuid: 'u-interrupt-1',
    timestamp: '2026-12-03T10:00:03.000Z',
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
    rowSource: 'harness',
  };
}

/**
 * One tool call as Claude Code 2.1.335 writes it: the assistant's tool_use
 * entry, then the user entry with its result. A refused call's result is an
 * error with Claude Code's `toolDenialKind` and `permissionDecision` beside it.
 */
function call(
  id: string,
  name: string,
  input: Record<string, unknown>,
  result: {
    text: string;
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
            is_error: refused,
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

/** Writes a rollout where Codex keeps it: `<root>/sessions/2026/11/20/rollout-<time>-<thread id>.jsonl`. */
async function rollout(
  root: string,
  threadId: string,
  lines: Record<string, unknown>[],
): Promise<string> {
  const name = `rollout-2026-11-20T10-00-00-${threadId}.jsonl`;
  const path = join(root, 'sessions', '2026', '11', '20', name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
  );
  return path;
}

/** A rollout's first line, as Codex 0.167 writes it. */
function meta(
  threadId: string,
  { cwd, source, parent }: { cwd: string; source: unknown; parent?: string },
) {
  return [
    {
      timestamp: '2026-11-20T10:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: parent ?? threadId,
        id: threadId,
        ...(parent !== undefined && parent !== ''
          ? { parent_thread_id: parent }
          : {}),
        source,
        timestamp: '2026-11-20T10:00:00.000Z',
        cwd,
        originator: 'codex_cli_rs',
        cli_version: '0.167.0',
        model_provider: 'openai',
      },
    },
  ];
}

/** A message the user typed, as Codex marks it: `user.text`. */
function typedMessage(id: string, turnId: string, text: string) {
  return {
    timestamp: '2026-11-20T10:00:01.000Z',
    type: 'response_item',
    payload: {
      type: 'message',
      id,
      role: 'user',
      content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: {
        turn_id: turnId,
        content_item_kinds: ['user.text'],
      },
    },
  };
}

async function touch(path: string, iso: string): Promise<void> {
  const time = new Date(iso);
  await utimes(path, time, time);
}

test('ClaudeCodeStore.memoryWrites keeps the diagnostic of a memory file that changed outside the tools', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const tabs = join(dir.path, 'projects', '-work', 'memory', 'tabs.md');
  await transcript(dir.path, '-work', SESSION, [
    typed('remember tabs'),
    ...call(
      'toolu-1',
      'Write',
      { file_path: tabs, content: 'Indent with tabs.\n' },
      {
        text: 'File created',
        toolUseResult: {
          type: 'create',
          filePath: tabs,
          content: 'Indent with tabs.\n',
          structuredPatch: [],
          originalFile: null,
        },
      },
    ),
    ...call(
      'toolu-2',
      'Edit',
      { file_path: tabs },
      {
        text: 'File edited',
        toolUseResult: {
          filePath: tabs,
          oldString: 'spaces',
          newString: 'two spaces',
          originalFile: 'Indent with spaces.\n',
          structuredPatch: [
            {
              oldStart: 1,
              oldLines: 1,
              newStart: 1,
              newLines: 1,
              lines: ['-Indent with spaces.', '+Indent with two spaces.'],
            },
          ],
        },
      },
    ),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const { writes, diagnostics } = await store.memoryWrites(listing, trajectory);

  assert.equal(writes.length, 2);
  assert.deepEqual(
    diagnostics.map(({ code }) => code),
    ['memory_changed_outside_tools'],
  );
});
