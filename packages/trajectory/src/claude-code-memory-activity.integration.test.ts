import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ClaudeCodeAdapter,
  ClaudeCodeMemoryFolder,
  ClaudeCodeSession,
} from '@deepagents/trajectory';

const SESSION = '7f1c2a90-0000-4000-8000-000000000031';

const STAMPED = [
  '---',
  'name: tabs',
  'description: indent with tabs',
  'metadata:',
  '  type: feedback',
  `  originSessionId: ${SESSION}`,
  '  modified: 2026-12-03T10:00:00.000Z',
  '---',
  '',
  'Indent with tabs.',
  '',
].join('\n');

test('a Read of a memory that succeeds is a read event of the session trajectory', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    ...call('toolu-1', 'Read', { file_path: path }, readResult(path)),
  ]);

  const activity = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(activity, {
    events: [
      {
        kind: 'read',
        path,
        trajectoryId: SESSION,
        stepId: 2,
        toolCallId: 'toolu-1',
      },
    ],
    diagnostics: [],
  });
});

test('a Read that errors is no event', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Read',
      { file_path: join(memory, 'gone.md') },
      'Error: File does not exist.',
      { isError: true },
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, []);
});

test('a Write that creates a memory is a created event whose after is the stamped text that reached disk, not the tool input', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Write',
      { file_path: path, content: 'the unstamped input' },
      writeResult('create', path, STAMPED, null),
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, [
    {
      kind: 'created',
      path,
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      after: STAMPED,
      before: null,
    },
  ]);
});

test('a Write that replaces a memory is an updated event whose before is the original file', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const after = STAMPED.replace('Indent with tabs.', 'Indent with spaces.');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Write',
      { file_path: path, content: after },
      writeResult('update', path, after, STAMPED),
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, [
    {
      kind: 'updated',
      path,
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      after,
      before: STAMPED,
    },
  ]);
});

test('a staged Write, which the CLI did not write, is no event', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Write',
      { file_path: path, content: STAMPED },
      { ...writeResult('create', path, STAMPED, null), staged: true },
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, []);
});

test('a Write that errors is no event', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Write',
      { file_path: path, content: STAMPED },
      'Error: File has not been read yet.',
      { isError: true },
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, []);
});

test('an Edit is an edited event whose after is the original with the patch applied, the CLI stamp included', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const after = STAMPED.replace(
    '2026-12-03T10:00:00.000Z',
    '2026-12-03T11:00:00.000Z',
  ).replace('Indent with tabs.', 'Indent with tabs, always.');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Edit',
      {
        file_path: path,
        old_string: 'Indent with tabs.',
        new_string: 'Indent with tabs, always.',
      },
      editResult(path, STAMPED, [
        {
          oldStart: 7,
          oldLines: 5,
          newStart: 7,
          newLines: 5,
          lines: [
            '-  modified: 2026-12-03T10:00:00.000Z',
            '+  modified: 2026-12-03T11:00:00.000Z',
            ' ---',
            ' ',
            '-Indent with tabs.',
            '+Indent with tabs, always.',
            ' ',
          ],
        },
      ]),
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, [
    {
      kind: 'edited',
      path,
      trajectoryId: SESSION,
      stepId: 2,
      toolCallId: 'toolu-1',
      after,
      before: STAMPED,
    },
  ]);
});

test('an Edit whose result kept no original file is an edited event with neither before nor after text', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Edit',
      { file_path: path, old_string: 'a', new_string: 'b' },
      editResult(path, null, [
        {
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          lines: ['-a', '+b'],
        },
      ]),
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(
    events.map((event) =>
      event.kind === 'edited' ? [event.before, event.after] : event.kind,
    ),
    [[null, null]],
  );
});

test('an Edit whose patch does not match the original, as when the CLI shows a tab as spaces, has no after text', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const before = 'list:\n\tone\n';
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Edit',
      { file_path: path, old_string: 'one', new_string: 'two' },
      editResult(path, before, [
        {
          oldStart: 2,
          oldLines: 1,
          newStart: 2,
          newLines: 1,
          lines: ['-  one', '+  two'],
        },
      ]),
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(
    events.map((event) =>
      event.kind === 'edited' ? [event.before, event.after] : event.kind,
    ),
    [[before, null]],
  );
});

test('only a *.md directly inside the folder counts: a sibling folder, a subfolder and another extension are ignored, and a path is resolved first', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Read',
      { file_path: join(dir.path, 'memory-old', 'tabs.md') },
      'text',
    ),
    ...call(
      'toolu-2',
      'Read',
      { file_path: join(memory, 'team', 'tabs.md') },
      'text',
    ),
    ...call('toolu-3', 'Read', { file_path: join(memory, 'tabs.txt') }, 'text'),
    ...call(
      'toolu-4',
      'Read',
      { file_path: `${memory}/team/../MEMORY.md` },
      'text',
    ),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(
    events.map((event) => [event.kind, event.path]),
    [['read', join(memory, 'MEMORY.md')]],
  );
});

test("a subagent's events come after the session's and carry the subagent's trajectory id", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-agent',
      'Agent',
      { description: 'Recall', prompt: 'read the memory' },
      'Done.',
    ),
    ...call('toolu-1', 'Read', { file_path: path }, readResult(path)),
  ]);
  const subagents = join(dir.path, SESSION, 'subagents');
  await mkdir(subagents, { recursive: true });
  await writeFile(
    join(subagents, 'agent-a1b2c3.jsonl'),
    jsonl([
      typed('read the memory', { isSidechain: true, agentId: 'a1b2c3' }),
      ...call('toolu-s1', 'Read', { file_path: path }, readResult(path), {
        isSidechain: true,
      }),
    ]),
  );
  await writeFile(
    join(subagents, 'agent-a1b2c3.meta.json'),
    JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu-agent' }),
  );

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(
    events.map((event) => [event.trajectoryId, event.stepId, event.kind]),
    [
      [SESSION, 3, 'read'],
      ['agent-a1b2c3', 2, 'read'],
    ],
  );
});

test('a relevant_memories attachment is a recalled event for each memory in the folder', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const transcript = await session(dir.path, [
    attached({
      type: 'relevant_memories',
      memories: [
        {
          path,
          content: STAMPED,
          mtimeMs: 1764756000000,
          header: 'tabs.md',
        },
        {
          path: join(dir.path, 'other', 'memory', 'spaces.md'),
          content: 'elsewhere',
          mtimeMs: 1764756000000,
          header: 'spaces.md',
        },
      ],
      fromTools: false,
    }),
  ]);

  const { events } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.deepEqual(events, [
    { kind: 'recalled', path, trajectoryId: SESSION, stepId: 2 },
  ]);
});

test("a write whose before is not the previous write's after is a memory_changed_outside_tools diagnostic that names both steps", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const changedOnDisk = STAMPED.replace('tabs.', 'tabs (by hand).');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Write',
      { file_path: path, content: STAMPED },
      writeResult('create', path, STAMPED, null),
    ),
    ...call(
      'toolu-2',
      'Write',
      { file_path: path, content: STAMPED },
      writeResult('update', path, STAMPED, changedOnDisk),
    ),
  ]);

  const { diagnostics } = new ClaudeCodeMemoryFolder({ path: memory }).activity(
    await readTrajectory(transcript),
  );

  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].code, 'memory_changed_outside_tools');
  assert.equal(diagnostics[0].path, path);
  assert.match(diagnostics[0].message, /step 2 of .*step 3 of /);
});

test('writes that follow one another on disk raise no diagnostic', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'memory');
  const path = join(memory, 'tabs.md');
  const after = STAMPED.replace('tabs.', 'tabs, always.');
  const transcript = await session(dir.path, [
    ...call(
      'toolu-1',
      'Write',
      { file_path: path, content: STAMPED },
      writeResult('create', path, STAMPED, null),
    ),
    ...call(
      'toolu-2',
      'Write',
      { file_path: path, content: after },
      writeResult('update', path, after, STAMPED),
    ),
  ]);

  const { events, diagnostics } = new ClaudeCodeMemoryFolder({
    path: memory,
  }).activity(await readTrajectory(transcript));

  assert.deepEqual(
    events.map((event) => event.kind),
    ['created', 'updated'],
  );
  assert.deepEqual(diagnostics, []);
});

/** The main transcript's trajectory, as ClaudeCodeAdapter reads it. */
async function readTrajectory(transcript: string) {
  const { trajectory } = await new ClaudeCodeAdapter().read(
    new ClaudeCodeSession(transcript),
  );
  return trajectory;
}

/** A main transcript that opens with a typed prompt, then holds the entries given. */
async function session(root: string, entries: Record<string, unknown>[]) {
  const transcript = join(root, `${SESSION}.jsonl`);
  await writeFile(transcript, jsonl([typed('remember this'), ...entries]));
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

/** One tool call as Claude Code writes it: the assistant's tool_use entry, then the user entry with its result. */
function call(
  id: string,
  name: string,
  input: Record<string, unknown>,
  toolUseResult: unknown,
  { isError = false, isSidechain = false } = {},
): Record<string, unknown>[] {
  const common = {
    isSidechain,
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
  };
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
      timestamp: `2026-12-03T10:00:01.000Z`,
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
            content: typeof toolUseResult === 'string' ? toolUseResult : 'done',
            is_error: isError,
          },
        ],
      },
      uuid: `u-result-${id}`,
      timestamp: '2026-12-03T10:00:02.000Z',
      toolUseResult,
    },
  ];
}

/** A Read result, as Claude Code 2.1.335 keeps it. */
function readResult(path: string) {
  return {
    type: 'text',
    file: {
      filePath: path,
      content: STAMPED,
      numLines: 11,
      startLine: 1,
      totalLines: 11,
    },
  };
}

/** A Write result, as Claude Code 2.1.335 keeps it for a memory file. */
function writeResult(
  type: 'create' | 'update',
  path: string,
  content: string,
  originalFile: string | null,
) {
  return {
    type,
    filePath: path,
    content,
    structuredPatch: [],
    originalFile,
    userModified: false,
    memdirStamped: true,
  };
}

/** An Edit result, as Claude Code 2.1.335 keeps it. */
function editResult(
  path: string,
  originalFile: string | null,
  structuredPatch: Record<string, unknown>[],
) {
  return {
    filePath: path,
    oldString: 'unused',
    newString: 'unused',
    originalFile,
    structuredPatch,
    userModified: false,
    replaceAll: false,
  };
}

/** An attachment entry, as Claude Code writes it. */
function attached(attachment: Record<string, unknown>) {
  return {
    parentUuid: 'u-typed-1',
    isSidechain: false,
    attachment,
    type: 'attachment',
    uuid: 'u-attachment-1',
    timestamp: '2026-12-03T10:00:03.000Z',
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.335',
  };
}
