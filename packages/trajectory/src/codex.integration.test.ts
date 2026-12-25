import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import {
  appendFile,
  mkdir,
  readFile,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import {
  CodexAdapter,
  CodexStore,
  CodexThread,
  SessionReadError,
  type Trajectory,
  codexInterrupts,
  codexLoadedSkills,
  codexPrompts,
} from '@deepagents/trajectory';

const PARENT = '01a1c0a0-17fa-7391-bf50-b4ae0fb14929';
const CHILD = '01a1c0a0-17fa-7391-bf50-b4ae0fb14930';
const ARCHIVED = '01a0fbf7-0000-7000-8000-000000000001';
const OLD = '01a0aaaa-0000-7000-8000-000000000002';

test('threads({ since }) lists rollouts from sessions and archived_sessions, .jsonl.zst and .jsonl, newest first', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const recent = await rollout(
    dir.path,
    'sessions',
    PARENT,
    conversation(PARENT),
    { zst: true },
  );
  const archived = await rollout(
    dir.path,
    'archived_sessions',
    ARCHIVED,
    conversation(ARCHIVED),
    {
      zst: false,
    },
  );
  const old = await rollout(dir.path, 'sessions', OLD, conversation(OLD), {
    zst: true,
  });
  await touch(recent, '2026-11-26T00:00:00Z');
  await touch(archived, '2026-11-25T00:00:00Z');
  await touch(old, '2026-11-01T00:00:00Z');

  const listed = await Array.fromAsync(
    new CodexStore({ root: dir.path }).threads({
      since: new Date('2026-11-20T00:00:00Z'),
    }),
    (thread) => thread.threadId,
  );

  assert.deepEqual(listed, [PARENT, ARCHIVED]);
});

test('listing a Codex store whose root does not exist rejects with ENOENT', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const root = join(dir.path, 'missing');

  const listing = Array.fromAsync(
    new CodexStore({ root }).threads({
      since: new Date('2026-01-01T00:00:00Z'),
    }),
  );

  await assert.rejects(listing, {
    code: 'ENOENT',
    path: join(root, 'sessions'),
  });
});

test('a Codex store with sessions and no archived_sessions lists its threads', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, 'sessions', PARENT, conversation(PARENT), {
    zst: false,
  });

  const listed = await Array.fromAsync(
    new CodexStore({ root: dir.path }).threads({
      since: new Date('2026-01-01T00:00:00Z'),
    }),
    (thread) => thread.threadId,
  );

  assert.deepEqual(listed, [PARENT]);
});

test('a Codex thread reads as ATIF-v1.8: the typed prompt is a user step, injected context is a system step, and the call pairs with its output', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, 'sessions', PARENT, conversation(PARENT), {
    zst: true,
  });
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.equal(trajectory.schema_version, 'ATIF-v1.8');
  assert.equal(trajectory.agent.name, 'codex');
  assert.deepEqual(
    trajectory.steps.map((step) => [step.source, step.message]),
    [
      ['system', '# AGENTS.md instructions for /work'],
      ['user', 'fix the failing test'],
      ['agent', 'Running the tests.'],
    ],
  );
  const agent = trajectory.steps[2];
  assert.strictEqual(agent.source, 'agent');
  assert.deepEqual(
    agent.tool_calls?.map((call) => [call.tool_call_id, call.function_name]),
    [['call-exec', 'exec']],
  );
  assert.deepEqual(
    agent.observation?.results.map((result) => result.source_call_id),
    ['call-exec'],
  );
});

test('each tool call of a Codex step carries the time of its own line beside its namespace, and the step the time of its first', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const line = (
    timestamp: string | undefined,
    payload: Record<string, unknown>,
  ) => ({ timestamp, type: 'response_item', payload });
  const lines = [
    ...conversation(PARENT),
    line('2026-11-20T10:02:00.120Z', {
      type: 'reasoning',
      id: 'rs-1',
      summary: [{ type: 'summary_text', text: 'Read both files.' }],
    }),
    line('2026-11-20T10:02:03.410Z', {
      type: 'function_call',
      id: 'fc-1',
      call_id: 'call-1',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'cat a.ts' }),
    }),
    line('2026-11-20T10:02:05.870Z', {
      type: 'function_call',
      id: 'fc-2',
      call_id: 'call-2',
      name: 'read_page',
      namespace: 'browser',
      arguments: JSON.stringify({ tab: 1 }),
    }),
    // JSON drops an undefined key: this line has no timestamp.
    line(undefined, {
      type: 'function_call',
      id: 'fc-3',
      call_id: 'call-3',
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'cat b.ts' }),
    }),
  ];
  await rollout(dir.path, 'sessions', PARENT, lines, { zst: false });
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  const step = trajectory.steps.at(-1);
  assert.strictEqual(step?.source, 'agent');
  assert.equal(step.timestamp, '2026-11-20T10:02:00.120Z');
  assert.deepEqual(step.tool_calls, [
    {
      tool_call_id: 'call-1',
      function_name: 'exec_command',
      arguments: { cmd: 'cat a.ts' },
      extra: { codex: { timestamp: '2026-11-20T10:02:03.410Z' } },
    },
    {
      tool_call_id: 'call-2',
      function_name: 'read_page',
      arguments: { tab: 1 },
      extra: {
        codex: {
          namespace: 'browser',
          timestamp: '2026-11-20T10:02:05.870Z',
        },
      },
    },
    {
      tool_call_id: 'call-3',
      function_name: 'exec_command',
      arguments: { cmd: 'cat b.ts' },
    },
  ]);
});

test('every key CodexAdapter keeps on an extra is under extra.codex: on a trajectory, a step, a call, a result, a subagent reference and the metrics', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const at = (second: number) =>
    `2026-11-20T10:02:${String(second).padStart(2, '0')}.000Z`;
  const item = (second: number, payload: Record<string, unknown>) => ({
    timestamp: at(second),
    type: 'response_item',
    payload,
  });
  const [meta, ...turn] = conversation(PARENT);
  const aborted = {
    type: 'turn_aborted',
    turn_id: `turn-${PARENT}`,
    reason: 'interrupted',
  };
  const path = await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      { ...meta, payload: { ...meta.payload, forked_from_id: OLD } },
      ...turn,
      ...spawn(CHILD),
      item(0, { type: 'reasoning', summary: [], encrypted_content: 'gAAAA' }),
      item(1, {
        type: 'function_call',
        call_id: 'call-page',
        name: 'read_page',
        namespace: 'browser',
        arguments: '{}',
      }),
      item(2, { type: 'web_search_call', id: 'ws-1', status: 'completed' }),
      {
        timestamp: at(3),
        type: 'token_usage_record',
        payload: {
          response_id: 'resp-1',
          usage: {
            input_tokens: 100,
            cached_input_tokens: 80,
            cache_write_input_tokens: 5,
            output_tokens: 30,
            reasoning_output_tokens: 7,
            total_tokens: 130,
          },
        },
      },
      item(4, {
        type: 'function_call_output',
        call_id: 'call-page',
        output: 'Exit code: 1\nno such tab',
      }),
      {
        timestamp: at(5),
        type: 'token_usage_record',
        payload: { usage: { input_tokens: 10, output_tokens: 2 } },
      },
      { timestamp: at(6), type: 'compacted', payload: { message: 'so far' } },
      item(7, {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'the subagent is done' }],
        internal_chat_message_metadata_passthrough: {
          content_item_kinds: ['multi_agent.subagent_notification'],
        },
      }),
      { timestamp: at(8), type: 'event_msg', payload: aborted },
      item(9, {
        type: 'function_call_output',
        call_id: 'call-of-another-thread',
        output: 'late',
      }),
    ],
    { zst: false },
  );
  await writeFile(path, `${await readFile(path, 'utf8')}{"type":"event_ms`);
  const [childMeta, ...childTurn] = conversation(CHILD, { parent: PARENT });
  await rollout(
    dir.path,
    'sessions',
    CHILD,
    [
      {
        ...childMeta,
        payload: {
          ...childMeta.payload,
          agent_nickname: 'Euler',
          agent_role: 'explorer',
        },
      },
      ...childTurn,
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepStrictEqual(extras(trajectory), [
    [
      'trajectory',
      {
        codex: {
          malformed_line_count: 1,
          cwd: '/work',
          gitBranch: null,
          title: 'fix the failing test',
          originator: 'codex_cli_rs',
          source: 'cli',
          forked_from_id: OLD,
        },
      },
    ],
    [
      'final_metrics',
      {
        codex: {
          includes_subagent_trajectories: true,
          total_cache_creation_tokens: 5,
          total_steps_including_subagents: 13,
        },
      },
    ],
    [
      'step 1 system',
      {
        codex: { role: 'user', content_item_kinds: ['agents_md.instructions'] },
      },
    ],
    [
      'step 2 user',
      { codex: { role: 'user', content_item_kinds: ['user.text'] } },
    ],
    [
      'step 3 agent',
      {
        codex: {
          message_ids: [`m-assistant-${PARENT}`],
          phases: ['commentary'],
        },
      },
    ],
    ['call call-exec', { codex: { timestamp: '2026-11-20T10:00:05.000Z' } }],
    [
      'result call-exec',
      {
        codex: {
          is_error: false,
          duration_ms: 1000,
          timestamp: '2026-11-20T10:00:06.000Z',
        },
      },
    ],
    ['step 4 agent', undefined],
    ['call call-spawn', { codex: { timestamp: '2026-11-20T10:01:00.000Z' } }],
    [
      'result call-spawn',
      {
        codex: {
          is_error: false,
          duration_ms: 2000,
          timestamp: '2026-11-20T10:01:02.000Z',
        },
      },
    ],
    [
      'subagent reference',
      { codex: { agent_nickname: 'Euler', agent_role: 'explorer' } },
    ],
    ['step 5 agent', { codex: { encrypted_reasoning: true } }],
    [
      'metrics',
      {
        codex: {
          cache_creation_input_tokens: 5,
          reasoning_output_tokens: 7,
          total_tokens: 130,
          response_id: 'resp-1',
        },
      },
    ],
    [
      'call call-page',
      {
        codex: { namespace: 'browser', timestamp: '2026-11-20T10:02:01.000Z' },
      },
    ],
    [
      'call ws-1',
      { codex: { status: 'completed', timestamp: '2026-11-20T10:02:02.000Z' } },
    ],
    [
      'result call-page',
      {
        codex: {
          is_error: true,
          duration_ms: 3000,
          timestamp: '2026-11-20T10:02:04.000Z',
        },
      },
    ],
    ['step 6 agent', { codex: { usage_only: true } }],
    [
      'metrics',
      {
        codex: {
          cache_creation_input_tokens: 0,
          reasoning_output_tokens: 0,
          total_tokens: 12,
        },
      },
    ],
    ['step 7 user', { codex: { is_compact_summary: true } }],
    [
      'step 8 user',
      {
        codex: {
          role: 'user',
          content_item_kinds: ['multi_agent.subagent_notification'],
          origin_kind: 'multi_agent.subagent_notification',
        },
      },
    ],
    ['step 9 system', { codex: { event_msg: aborted } }],
    ['step 10 system', undefined],
    [
      'result of no call',
      {
        codex: {
          is_error: false,
          timestamp: '2026-11-20T10:02:09.000Z',
          orphan_tool_call_id: 'call-of-another-thread',
        },
      },
    ],
    [
      'trajectory',
      {
        codex: {
          agent_id: CHILD,
          agent_nickname: 'Euler',
          agent_role: 'explorer',
          agent_path: null,
          parent_thread_id: PARENT,
          spawn_depth: null,
          source: 'subagent_other',
        },
      },
    ],
    ['final_metrics', { codex: { total_cache_creation_tokens: 0 } }],
    [
      'step 1 system',
      {
        codex: { role: 'user', content_item_kinds: ['agents_md.instructions'] },
      },
    ],
    [
      'step 2 user',
      { codex: { role: 'user', content_item_kinds: ['user.text'] } },
    ],
    [
      'step 3 agent',
      {
        codex: {
          message_ids: [`m-assistant-${CHILD}`],
          phases: ['commentary'],
        },
      },
    ],
    ['call call-exec', { codex: { timestamp: '2026-11-20T10:00:05.000Z' } }],
    [
      'result call-exec',
      {
        codex: {
          is_error: false,
          duration_ms: 1000,
          timestamp: '2026-11-20T10:00:06.000Z',
        },
      },
    ],
  ]);
});

test('a step a revert replaced is marked reverted under extra.codex, whoever wrote it, and the steps of the new history are not', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, 'sessions', PARENT, conversation(PARENT), {
    zst: false,
  });
  const [meta, turnContext, , prompt] = conversation(PARENT, {
    prompt: 'fix the other test',
  });
  await rollout(
    dir.path,
    'sessions',
    `${PARENT}_${OLD}`,
    [
      {
        ...meta,
        payload: {
          ...meta.payload,
          history_base: { thread_id: PARENT, end_ordinal_exclusive: 2 },
        },
      },
      turnContext,
      prompt,
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepStrictEqual(
    trajectory.steps.map((step) => [step.source, step.extra]),
    [
      [
        'system',
        {
          codex: {
            role: 'user',
            content_item_kinds: ['agents_md.instructions'],
            reverted: true,
          },
        },
      ],
      [
        'user',
        {
          codex: {
            role: 'user',
            content_item_kinds: ['user.text'],
            reverted: true,
          },
        },
      ],
      [
        'agent',
        {
          codex: {
            message_ids: [`m-assistant-${PARENT}`],
            phases: ['commentary'],
            reverted: true,
          },
        },
      ],
      ['user', { codex: { role: 'user', content_item_kinds: ['user.text'] } }],
    ],
  );
});

test("a Codex thread's title is its first typed prompt, not a subagent notification or a compaction summary before it", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const [meta, turnContext, , prompt] = conversation(PARENT);
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      meta,
      turnContext,
      {
        timestamp: '2026-11-20T10:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'the subagent is done' }],
          internal_chat_message_metadata_passthrough: {
            content_item_kinds: ['multi_agent.subagent_notification'],
          },
        },
      },
      {
        timestamp: '2026-11-20T10:00:02.000Z',
        type: 'compacted',
        payload: { message: 'summary of the work so far' },
      },
      prompt,
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepStrictEqual(trajectory.extra, {
    codex: {
      cwd: '/work',
      gitBranch: null,
      title: 'fix the failing test',
      originator: 'codex_cli_rs',
      source: 'cli',
    },
  });
});

/** Each `extra` of a trajectory and its subagents, by the place that holds it. */
function extras(trajectory: Trajectory): [place: string, extra: unknown][] {
  return [
    ['trajectory', trajectory.extra],
    ['final_metrics', trajectory.final_metrics?.extra],
    ...trajectory.steps.flatMap((step): [string, unknown][] => [
      [`step ${step.step_id} ${step.source}`, step.extra],
      ...(step.source === 'agent' && step.metrics
        ? [['metrics', step.metrics.extra] satisfies [string, unknown]]
        : []),
      ...(step.source === 'agent' ? (step.tool_calls ?? []) : []).map(
        (call): [string, unknown] => [`call ${call.tool_call_id}`, call.extra],
      ),
      ...(step.observation?.results ?? []).flatMap(
        (result): [string, unknown][] => [
          [`result ${result.source_call_id ?? 'of no call'}`, result.extra],
          ...(result.subagent_trajectory_ref ?? []).map(
            (ref): [string, unknown] => ['subagent reference', ref.extra],
          ),
        ],
      ),
    ]),
    ...(trajectory.subagent_trajectories ?? []).flatMap(extras),
  ];
}

test('a rollout that names a parent thread groups under it and embeds as a linked subagent', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [...conversation(PARENT), ...spawn(CHILD)],
    { zst: true },
  );
  await rollout(
    dir.path,
    'sessions',
    CHILD,
    conversation(CHILD, { parent: PARENT, prompt: 'check the docs' }),
    { zst: true },
  );

  const listed = await threads(dir.path);
  assert.deepEqual(
    listed.map((thread) => thread.threadId),
    [PARENT],
  );

  const { trajectory } = await new CodexAdapter().read(listed[0]);
  const subagents = trajectory.subagent_trajectories ?? [];
  const embedded = subagents.at(0);
  assert.equal(subagents.length, 1);
  assert.equal(embedded?.trajectory_id, `agent-${CHILD}`);
  assert.deepEqual(
    embedded.steps
      .filter((step) => step.source === 'user')
      .map((step) => step.message),
    ['check the docs'],
  );
  const refs = trajectory.steps.flatMap((step) =>
    (step.observation?.results ?? []).flatMap(
      (result) => result.subagent_trajectory_ref ?? [],
    ),
  );
  assert.deepEqual(
    refs.map((ref) => ref.trajectory_id),
    [embedded.trajectory_id],
  );

  const { trajectory: alone } = await new CodexAdapter().read(listed[0], {
    subagents: false,
  });
  assert.equal(alone.subagent_trajectories, undefined);
});

test('a read with a run places the root thread in it, its subagents keep the thread id, and a read without one keeps the thread id', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [...conversation(PARENT), ...spawn(CHILD)],
    { zst: true },
  );
  await rollout(
    dir.path,
    'sessions',
    CHILD,
    conversation(CHILD, { parent: PARENT, prompt: 'check the docs' }),
    { zst: true },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);
  const run = {
    id: '01a1c0a0-17fa-7391-bf50-b4ae0fb14900',
    continuedBy: 'rollout-of-the-next-thread',
  };
  const adapter = new CodexAdapter();

  const { trajectory: placed } = await adapter.read(thread, { run });
  const { trajectory: alone } = await adapter.read(thread);

  assert.deepEqual(
    [placed.session_id, placed.continued_trajectory_ref],
    [run.id, run.continuedBy],
  );
  assert.deepEqual(
    placed.subagent_trajectories?.map((sub) => sub.session_id),
    [PARENT],
  );
  assert.deepEqual(
    [alone.session_id, alone.continued_trajectory_ref],
    [PARENT, undefined],
  );
});

test('a .jsonl.zst rollout that does not decode throws SessionReadError naming it', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await rollout(
    dir.path,
    'sessions',
    PARENT,
    conversation(PARENT),
    { zst: true },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);
  await writeFile(path, Buffer.from('not zstd at all'));

  await assert.rejects(
    () => new CodexAdapter().read(thread),
    (error: unknown) =>
      error instanceof SessionReadError && error.path === path,
  );
});

test('an interrupted Codex turn is a system step at its place in the thread and an interrupt with its reason; a completed turn is neither', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const first = conversation(PARENT);
  const at = (second: number) =>
    `2026-11-20T10:01:${String(second).padStart(2, '0')}.000Z`;
  const aborted = { turn_id: `turn-${PARENT}` };
  const next = { turn_id: `turn-2-${PARENT}` };
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      ...first,
      {
        timestamp: at(0),
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm-aborted',
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: '<turn_aborted>\nThe previous turn was interrupted on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>',
            },
          ],
          internal_chat_message_metadata_passthrough: {
            ...aborted,
            content_item_kinds: ['generic.turn_aborted'],
          },
        },
      },
      {
        timestamp: at(1),
        type: 'event_msg',
        payload: {
          type: 'turn_aborted',
          root_turn_id: aborted.turn_id,
          ...aborted,
          reason: 'interrupted',
          duration_ms: 2300,
        },
      },
      {
        timestamp: at(2),
        type: 'turn_context',
        payload: { ...next, cwd: '/work', model: 'gpt-6-astra' },
      },
      {
        timestamp: at(3),
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm-user-2',
          role: 'user',
          content: [{ type: 'input_text', text: 'use the other file' }],
          internal_chat_message_metadata_passthrough: {
            ...next,
            content_item_kinds: ['user.text'],
          },
        },
      },
      {
        timestamp: at(4),
        type: 'response_item',
        payload: {
          type: 'message',
          status: 'completed',
          id: 'm-assistant-2',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done.', annotations: [] }],
          phase: 'final_answer',
          internal_chat_message_metadata_passthrough: next,
        },
      },
      {
        timestamp: at(5),
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          ...next,
          last_agent_message: 'Done.',
        },
      },
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepEqual(
    trajectory.steps.map((step) => [step.step_id, step.source, step.message]),
    [
      [1, 'system', '# AGENTS.md instructions for /work'],
      [2, 'user', 'fix the failing test'],
      [3, 'agent', 'Running the tests.'],
      [
        4,
        'system',
        '<turn_aborted>\nThe previous turn was interrupted on purpose. Any running unified exec processes may still be running in the background. If any tools/commands were aborted, they may have partially executed.\n</turn_aborted>',
      ],
      [5, 'system', ''],
      [6, 'user', 'use the other file'],
      [7, 'agent', 'Done.'],
    ],
  );
  assert.deepEqual(codexInterrupts(trajectory), [
    { trajectoryId: PARENT, stepId: 5, reason: 'interrupted' },
  ]);
});

test('a Codex turn interrupted before its prompt was recorded reads as one interrupt step, in a thread and in a subagent alike', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const abortedOnly = (threadId: string, parent?: string) => [
    conversation(threadId, { parent })[0],
    {
      timestamp: '2026-11-20T10:02:00.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: `turn-${threadId}` },
    },
    {
      timestamp: '2026-11-20T10:02:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'turn_aborted',
        turn_id: `turn-${threadId}`,
        reason: 'interrupted',
      },
    },
  ];
  await rollout(dir.path, 'sessions', PARENT, abortedOnly(PARENT), {
    zst: false,
  });
  await rollout(dir.path, 'sessions', CHILD, abortedOnly(CHILD, PARENT), {
    zst: false,
  });
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepEqual(codexInterrupts(trajectory), [
    { trajectoryId: PARENT, stepId: 1, reason: 'interrupted' },
    { trajectoryId: `agent-${CHILD}`, stepId: 1, reason: 'interrupted' },
  ]);
});

test('a Codex thread gives how it ran from its session_meta: a codex exec run is source exec, originator codex_exec', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const [meta, ...rest] = conversation(PARENT);
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      {
        ...meta,
        payload: { ...meta.payload, source: 'exec', originator: 'codex_exec' },
      },
      ...rest,
    ],
    { zst: true },
  );
  await rollout(
    dir.path,
    'sessions',
    CHILD,
    conversation(CHILD, { parent: PARENT }),
    {
      zst: false,
    },
  );

  const [listed] = await threads(dir.path);
  const found = await new CodexStore({ root: dir.path }).thread(PARENT);

  assert.deepEqual(
    [listed, found].map((thread) => [
      thread?.threadId,
      thread?.source,
      thread?.originator,
    ]),
    [
      [PARENT, 'exec', 'codex_exec'],
      [PARENT, 'exec', 'codex_exec'],
    ],
  );
});

test('a user message is a user step only when Codex marks it typed (user.text); a heartbeat, injected context and a developer message are system steps that keep their content_item_kinds', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const [meta, turnContext] = conversation(PARENT);
  const message = (
    role: string,
    text: string,
    kinds: string[] | undefined,
    second: number,
  ) => ({
    timestamp: `2026-11-20T10:03:${String(second).padStart(2, '0')}.000Z`,
    type: 'response_item',
    payload: {
      type: 'message',
      id: `m-${second}`,
      role,
      content: [{ type: 'input_text', text }],
      ...(kinds
        ? {
            internal_chat_message_metadata_passthrough: {
              turn_id: `turn-${PARENT}`,
              content_item_kinds: kinds,
            },
          }
        : {}),
    },
  });
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      meta,
      turnContext,
      message('developer', '<permissions instructions>sandboxed', undefined, 1),
      message(
        'user',
        '<heartbeat>\n<automation_id>weekly-audit</automation_id>\n</heartbeat>',
        ['user.heartbeat'],
        2,
      ),
      message(
        'user',
        '<environment_context>\n<cwd>/work</cwd>\n</environment_context>',
        ['environments.environment_context'],
        3,
      ),
      message('user', 'rename the helper', ['user.text'], 4),
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepEqual(
    trajectory.steps.map((step) => [step.source, step.extra?.codex]),
    [
      ['system', { role: 'developer' }],
      ['system', { role: 'user', content_item_kinds: ['user.heartbeat'] }],
      [
        'system',
        {
          role: 'user',
          content_item_kinds: ['environments.environment_context'],
        },
      ],
      ['user', { role: 'user', content_item_kinds: ['user.text'] }],
    ],
  );
});

test('every rollout line becomes a step, feeds one, or is a counted diagnostic: unused event types are unmapped entries and a bad line names its file and line', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const lines = conversation(PARENT);
  const path = await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      ...lines,
      {
        timestamp: '2026-11-20T10:04:00.000Z',
        type: 'event_msg',
        payload: { type: 'thread_settings_applied' },
      },
      {
        timestamp: '2026-11-20T10:04:01.000Z',
        type: 'event_msg',
        payload: { type: 'thread_settings_applied' },
      },
      {
        timestamp: '2026-11-20T10:04:02.000Z',
        type: 'world_state',
        payload: {},
      },
    ],
    { zst: false },
  );
  const text = await readFile(path, 'utf8');
  await writeFile(path, `${text}{"type":"event_msg","payload":{"ty\n`);
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { diagnostics } = await new CodexAdapter().read(thread);

  assert.deepEqual(
    diagnostics.map(({ code, line, entryType, count }) => ({
      code,
      line,
      entryType,
      count,
    })),
    [
      {
        code: 'invalid_json_line',
        line: lines.length + 4,
        entryType: undefined,
        count: undefined,
      },
      {
        code: 'unmapped_entry',
        line: undefined,
        entryType: 'event_msg:thread_settings_applied',
        count: 2,
      },
      {
        code: 'unmapped_entry',
        line: undefined,
        entryType: 'world_state',
        count: 1,
      },
    ],
  );
});

test('a response_item message without a role is counted as unmapped_entry under response_item:message', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      ...conversation(PARENT),
      {
        timestamp: '2026-11-20T10:04:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          content: [{ type: 'input_text', text: 'who said this?' }],
        },
      },
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { diagnostics } = await new CodexAdapter().read(thread);

  assert.deepEqual(diagnostics, [
    {
      code: 'unmapped_entry',
      path,
      entryType: 'response_item:message',
      count: 1,
      message: '1 response_item:message lines carry nothing a step holds',
    },
  ]);
});

test("a Codex read lists the root's diagnostics, then each subagent's in the thread's order, also when the first subagent's file loads last", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const second = OLD;
  const unmapped = {
    timestamp: '2026-11-20T10:04:00.000Z',
    type: 'world_state',
    payload: {},
  };
  const rootPath = await rollout(
    dir.path,
    'sessions',
    PARENT,
    [...conversation(PARENT), unmapped],
    { zst: false },
  );
  const firstPath = await rollout(
    dir.path,
    'sessions',
    CHILD,
    [...conversation(CHILD, { parent: PARENT }), unmapped],
    { zst: false },
  );
  const secondPath = await rollout(
    dir.path,
    'sessions',
    second,
    [...conversation(second, { parent: PARENT }), unmapped],
    { zst: false },
  );
  // readFile reads in chunks of at most 512 KB, so this blank line costs the first subagent 64 more reads than the second.
  const blankLine = `${' '.repeat(32 * 1024 * 1024)}\n`;
  await appendFile(firstPath, `${blankLine}{"type":"event_msg","pay`);
  await appendFile(secondPath, '{"type":"event_msg","pay');
  const thread = new CodexThread(
    PARENT,
    [rootPath],
    [
      { threadId: CHILD, rolloutPaths: [firstPath] },
      { threadId: second, rolloutPaths: [secondPath] },
    ],
  );

  const { diagnostics } = await new CodexAdapter().read(thread);

  const unmappedEntry = {
    code: 'unmapped_entry',
    entryType: 'world_state',
    count: 1,
    message: '1 world_state lines carry nothing a step holds',
  };
  const partialLastLine = {
    code: 'partial_last_line',
    message:
      'the last line is not yet a complete rollout line; Codex may still be writing it',
  };
  const lineCount = conversation(CHILD, { parent: PARENT }).length + 1;
  assert.deepStrictEqual(diagnostics, [
    { ...unmappedEntry, path: rootPath },
    { ...partialLastLine, path: firstPath, line: lineCount + 2 },
    { ...unmappedEntry, path: firstPath },
    { ...partialLastLine, path: secondPath, line: lineCount + 1 },
    { ...unmappedEntry, path: secondPath },
  ]);
});

test('a tool output longer than 256 KB is kept whole, not truncated', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const lines = conversation(PARENT);
  const long = 'x'.repeat(300_000);
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    lines.map((line) =>
      line.type === 'response_item' &&
      line.payload.type === 'custom_tool_call_output'
        ? {
            ...line,
            payload: {
              ...line.payload,
              output: [{ type: 'input_text', text: long }],
            },
          }
        : line,
    ),
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  const agent = trajectory.steps.find((step) => step.source === 'agent');
  const result = agent?.observation?.results.at(0);
  assert.equal(result?.content, long);
  assert.deepEqual(result.extra, {
    codex: {
      is_error: false,
      duration_ms: 1000,
      timestamp: '2026-11-20T10:00:06.000Z',
    },
  });
});

test('an output whose call is not in the thread is a system step that keeps its own line flags: inherited history stays copied context', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const [meta, turnContext, , prompt] = conversation(PARENT);
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      {
        ...meta,
        payload: { ...meta.payload, subagent_history_start_ordinal: 3 },
      },
      turnContext,
      {
        timestamp: '2026-11-20T10:05:00.000Z',
        ordinal: 2,
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call-of-the-parent',
          output: 'inherited',
        },
      },
      prompt,
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  const orphan = trajectory.steps.find((step) => step.source === 'system');
  assert.equal(orphan?.is_copied_context, true);
  assert.deepEqual(orphan.observation?.results, [
    {
      content: 'inherited',
      extra: {
        codex: {
          is_error: false,
          timestamp: '2026-11-20T10:05:00.000Z',
          orphan_tool_call_id: 'call-of-the-parent',
        },
      },
    },
  ]);
});

test('codexPrompts lists only what the user typed: not a heartbeat, a subagent notification, a compaction summary or injected context', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const lines = conversation(PARENT);
  const userMessage = (text: string, kinds: string[], second: number) => ({
    timestamp: `2026-11-20T10:06:${String(second).padStart(2, '0')}.000Z`,
    type: 'response_item',
    payload: {
      type: 'message',
      id: `m-6-${second}`,
      role: 'user',
      content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: {
        turn_id: `turn-${PARENT}`,
        content_item_kinds: kinds,
      },
    },
  });
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      ...lines,
      userMessage('<heartbeat>\n</heartbeat>', ['user.heartbeat'], 1),
      userMessage(
        '<subagent_notification>done</subagent_notification>',
        ['multi_agent.subagent_notification'],
        2,
      ),
      {
        timestamp: '2026-11-20T10:06:03.000Z',
        type: 'compacted',
        payload: { message: 'summary of the work so far' },
      },
      userMessage('now run the linter', ['user.text'], 4),
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  assert.deepEqual(
    codexPrompts(trajectory).map(({ form, text }) => ({ form, text })),
    [
      { form: 'typed', text: 'fix the failing test' },
      { form: 'typed', text: 'now run the linter' },
    ],
  );
  const first = codexPrompts(trajectory).at(0);
  assert.equal(
    trajectory.steps.find((step) => step.step_id === first?.stepId)?.message,
    'fix the failing test',
  );
  assert.equal(first?.trajectoryId, PARENT);
});

test('a skill Codex injects when the user names it is a loaded skill with the name and SKILL.md path its message carries', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const lines = conversation(PARENT);
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      ...lines,
      {
        timestamp: '2026-11-20T10:07:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'm-skill',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<skill>\n<name>doc-gardener</name>\n<path>/work/.codex/skills/doc-gardener/SKILL.md</path>\n---\nname: doc-gardener\n---\nKeep the docs current.\n</skill>',
            },
          ],
          internal_chat_message_metadata_passthrough: {
            turn_id: `turn-${PARENT}`,
            content_item_kinds: ['skills.selected_skill_instructions'],
          },
        },
      },
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);

  const { trajectory } = await new CodexAdapter().read(thread);

  const skills = codexLoadedSkills(trajectory);
  assert.deepEqual(
    skills.map(({ name, skillFile }) => ({ name, skillFile })),
    [
      {
        name: 'doc-gardener',
        skillFile: '/work/.codex/skills/doc-gardener/SKILL.md',
      },
    ],
  );
  assert.equal(
    trajectory.steps.find((step) => step.step_id === skills[0]?.stepId)?.source,
    'system',
  );
});

async function threads(root: string) {
  const listed = await Array.fromAsync(
    new CodexStore({ root }).threads({
      since: new Date('2026-01-01T00:00:00Z'),
    }),
  );
  return listed;
}

/** Writes a rollout where Codex keeps it: `<root>/<folder>/2026/11/20/rollout-<time>-<thread id>.jsonl[.zst]`. */
async function rollout(
  root: string,
  folder: 'sessions' | 'archived_sessions',
  threadId: string,
  lines: Record<string, unknown>[],
  { zst }: { zst: boolean },
): Promise<string> {
  const name = `rollout-2026-11-20T10-00-00-${threadId}.jsonl${zst ? '.zst' : ''}`;
  const path = join(root, folder, '2026', '11', '20', name);
  await mkdir(dirname(path), { recursive: true });
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  await writeFile(path, zst ? zstdCompressSync(Buffer.from(text)) : text);
  return path;
}

/** One turn as Codex 0.167 writes it: meta, injected AGENTS.md, a typed prompt, a reply, a tool call and its output. */
function conversation(
  threadId: string,
  {
    parent,
    prompt = 'fix the failing test',
  }: { parent?: string; prompt?: string } = {},
) {
  const turn = { turn_id: `turn-${threadId}` };
  const entries: [string, Record<string, unknown>][] = [
    [
      'session_meta',
      {
        session_id: parent ?? threadId,
        id: threadId,
        ...(parent !== undefined && parent !== ''
          ? {
              parent_thread_id: parent,
              source: { subagent: { other: 'worker' } },
            }
          : { source: 'cli' }),
        timestamp: '2026-11-20T10:00:00.000Z',
        cwd: '/work',
        originator: 'codex_cli_rs',
        cli_version: '0.167.0',
        model_provider: 'openai',
      },
    ],
    [
      'turn_context',
      {
        ...turn,
        cwd: '/work',
        approval_policy: 'on-request',
        model: 'gpt-6-astra',
      },
    ],
    [
      'response_item',
      {
        type: 'message',
        id: `m-ctx-${threadId}`,
        role: 'user',
        content: [
          { type: 'input_text', text: '# AGENTS.md instructions for /work' },
        ],
        internal_chat_message_metadata_passthrough: {
          ...turn,
          content_item_kinds: ['agents_md.instructions'],
        },
      },
    ],
    [
      'response_item',
      {
        type: 'message',
        id: `m-user-${threadId}`,
        role: 'user',
        content: [{ type: 'input_text', text: prompt }],
        internal_chat_message_metadata_passthrough: {
          ...turn,
          content_item_kinds: ['user.text'],
        },
      },
    ],
    [
      'response_item',
      {
        type: 'message',
        status: 'completed',
        id: `m-assistant-${threadId}`,
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Running the tests.', annotations: [] },
        ],
        phase: 'commentary',
        internal_chat_message_metadata_passthrough: {
          ...turn,
          content_item_kinds: ['unknown'],
        },
      },
    ],
    [
      'response_item',
      {
        type: 'custom_tool_call',
        id: `ct-${threadId}`,
        status: 'completed',
        call_id: 'call-exec',
        name: 'exec',
        input: 'npm test',
        internal_chat_message_metadata_passthrough: turn,
      },
    ],
    [
      'response_item',
      {
        type: 'custom_tool_call_output',
        id: `cto-${threadId}`,
        call_id: 'call-exec',
        output: [{ type: 'input_text', text: '1 test failed' }],
        internal_chat_message_metadata_passthrough: turn,
      },
    ],
  ];
  return entries.map(([type, payload], ordinal) => ({
    timestamp: `2026-11-20T10:00:${String(ordinal).padStart(2, '0')}.000Z`,
    ordinal,
    type,
    payload,
  }));
}

/** The parent's call that starts a subagent thread, its output, and the event that names the new thread. */
function spawn(childId: string) {
  const turn = { turn_id: 'turn-spawn' };
  return [
    {
      timestamp: '2026-11-20T10:01:00.000Z',
      ordinal: 50,
      type: 'response_item',
      payload: {
        type: 'function_call',
        id: 'fc-spawn',
        call_id: 'call-spawn',
        name: 'spawn_agent',
        arguments: JSON.stringify({ message: 'check the docs' }),
        internal_chat_message_metadata_passthrough: turn,
      },
    },
    {
      timestamp: '2026-11-20T10:01:01.000Z',
      ordinal: 51,
      type: 'event_msg',
      payload: {
        type: 'collab_agent_spawn_end',
        new_thread_id: childId,
        call_id: 'call-spawn',
      },
    },
    {
      timestamp: '2026-11-20T10:01:02.000Z',
      ordinal: 52,
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        id: 'fco-spawn',
        call_id: 'call-spawn',
        output: JSON.stringify({ agent_id: childId }),
        internal_chat_message_metadata_passthrough: turn,
      },
    },
  ];
}

async function touch(path: string, iso: string): Promise<void> {
  const time = new Date(iso);
  await utimes(path, time, time);
}

test('a Codex turn the user stopped or replaced is an interrupt fact, and a review that ended is not', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const reasons = ['interrupted', 'replaced', 'review_ended'] as const;
  await rollout(
    dir.path,
    'sessions',
    PARENT,
    [
      conversation(PARENT)[0],
      ...reasons.flatMap((reason, index) => [
        {
          timestamp: `2026-11-20T10:0${index}:00.000Z`,
          type: 'event_msg',
          payload: { type: 'task_started', turn_id: `turn-${index}` },
        },
        {
          timestamp: `2026-11-20T10:0${index}:01.000Z`,
          type: 'event_msg',
          payload: { type: 'turn_aborted', turn_id: `turn-${index}`, reason },
        },
      ]),
    ],
    { zst: false },
  );
  const thread = (await threads(dir.path)).at(0);
  assert.ok(thread);
  const adapter = new CodexAdapter();
  const { trajectory } = await adapter.read(thread);

  const facts = adapter.facts.interrupts(trajectory);

  assert.deepEqual(
    codexInterrupts(trajectory).map(({ reason }) => reason),
    ['interrupted', 'replaced', 'review_ended'],
  );
  assert.equal(facts.length, 2);
});
