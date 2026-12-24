import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ClaudeCodeStore } from '@deepagents/trajectory';

const SESSION = '7f1c2a90-0000-4000-8000-000000000061';
const SINCE = new Date('2026-01-01T00:00:00Z');
const FULL = 'FULL-OUTPUT-'.repeat(5000);

test('ClaudeCodeStore.persistedOutputs gives the full text of the .txt file a result names in persistedOutputPath, and nothing for a result kept whole', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const { toolResults } = await project(dir.path);
  const saved = join(toolResults, 'b543wpu0b.txt');
  await writeFile(saved, FULL);
  await transcript(dir.path, [
    typed('run both'),
    assistant('msg-1', [bash('toolu-big'), bash('toolu-small')]),
    toolResult('toolu-big', preview(saved), {
      stdout: '',
      stderr: '',
      interrupted: false,
      isImage: false,
      persistedOutputPath: saved,
      persistedOutputSize: FULL.length,
    }),
    toolResult('toolu-small', 'ok', { stdout: 'ok' }),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, {
    outputs: [
      { trajectoryId: SESSION, stepId: 2, toolCallId: 'toolu-big', text: FULL },
    ],
    diagnostics: [],
  });
});

test('ClaudeCodeStore.persistedOutputs finds the file through the preview header when toolUseResult has no persistedOutputPath, as WebFetch records it', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const { toolResults } = await project(dir.path);
  const saved = join(toolResults, 'toolu-fetch.txt');
  await writeFile(saved, FULL);
  await transcript(dir.path, [
    typed('fetch the page'),
    assistant('msg-1', [
      {
        type: 'tool_use',
        id: 'toolu-fetch',
        name: 'WebFetch',
        input: { url: 'https://example.com', prompt: 'read it' },
      },
    ]),
    toolResult('toolu-fetch', preview(saved), {
      bytes: FULL.length,
      code: 200,
      codeText: 'OK',
      result: FULL,
      durationMs: 120,
      url: 'https://example.com',
    }),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, {
    outputs: [
      {
        trajectoryId: SESSION,
        stepId: 2,
        toolCallId: 'toolu-fetch',
        text: FULL,
      },
    ],
    diagnostics: [],
  });
});

test("ClaudeCodeStore.persistedOutputs reads the session's own tool-results/ when the recorded path names a project folder that moved", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const { toolResults } = await project(dir.path);
  await writeFile(join(toolResults, 'b543wpu0b.txt'), FULL);
  const recorded = join(
    dir.path,
    'moved-away',
    'projects',
    '-old-work',
    SESSION,
    'tool-results',
    'b543wpu0b.txt',
  );
  await transcript(dir.path, [
    typed('run it'),
    assistant('msg-1', [bash('toolu-big')]),
    toolResult('toolu-big', preview(recorded), {
      stdout: '',
      persistedOutputPath: recorded,
      persistedOutputSize: FULL.length,
    }),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, {
    outputs: [
      { trajectoryId: SESSION, stepId: 2, toolCallId: 'toolu-big', text: FULL },
    ],
    diagnostics: [],
  });
});

test('ClaudeCodeStore.persistedOutputs gives the text parts of a .json file of content blocks, joined by newlines', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const { toolResults } = await project(dir.path);
  const saved = join(toolResults, 'mcp-search-1.json');
  await writeFile(
    saved,
    JSON.stringify([
      { type: 'text', text: 'first part' },
      { type: 'image', source: { type: 'base64', data: 'AAAA' } },
      { type: 'text', text: 'second part' },
    ]),
  );
  await transcript(dir.path, [
    typed('search'),
    assistant('msg-1', [
      {
        type: 'tool_use',
        id: 'toolu-mcp',
        name: 'mcp__docs__search',
        input: { query: 'persisted' },
      },
    ]),
    toolResult('toolu-mcp', preview(saved), {
      persistedOutputPath: saved,
      persistedOutputSize: 128,
    }),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, {
    outputs: [
      {
        trajectoryId: SESSION,
        stepId: 2,
        toolCallId: 'toolu-mcp',
        text: 'first part\nsecond part',
      },
    ],
    diagnostics: [],
  });
});

test("ClaudeCodeStore.persistedOutputs reads a subagent's saved output from the main session's tool-results/, under the subagent's trajectory id", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const { folder, toolResults } = await project(dir.path);
  const saved = join(toolResults, 'toolu-sub.txt');
  await writeFile(saved, FULL);
  await transcript(dir.path, [
    typed('explore'),
    assistant('msg-1', [
      {
        type: 'tool_use',
        id: 'toolu-agent',
        name: 'Agent',
        input: { description: 'Explore', prompt: 'map the repo' },
      },
    ]),
    toolResult('toolu-agent', 'The repo is large.', {
      status: 'completed',
    }),
  ]);
  const subagents = join(folder, SESSION, 'subagents');
  await mkdir(subagents, { recursive: true });
  const sidechain = { isSidechain: true, agentId: 'x1' };
  await writeFile(
    join(subagents, 'agent-x1.jsonl'),
    [
      { ...typed('map the repo'), ...sidechain, origin: undefined },
      { ...assistant('msg-s1', [bash('toolu-sub')]), ...sidechain },
      {
        ...toolResult('toolu-sub', preview(saved), {
          stdout: '',
          persistedOutputPath: saved,
          persistedOutputSize: FULL.length,
        }),
        ...sidechain,
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );
  await writeFile(
    join(subagents, 'agent-x1.meta.json'),
    JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu-agent' }),
  );
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, {
    outputs: [
      {
        trajectoryId: 'agent-x1',
        stepId: 2,
        toolCallId: 'toolu-sub',
        text: FULL,
      },
    ],
    diagnostics: [],
  });
});

test('ClaudeCodeStore.persistedOutputs gives no output and one missing_persisted_output diagnostic for a saved output whose file is gone', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const { toolResults } = await project(dir.path);
  const saved = join(toolResults, 'b543wpu0b.txt');
  await transcript(dir.path, [
    typed('run it'),
    assistant('msg-1', [bash('toolu-big')]),
    toolResult('toolu-big', preview(saved), {
      stdout: '',
      persistedOutputPath: saved,
      persistedOutputSize: FULL.length,
    }),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (await Array.fromAsync(store.sessions({ since: SINCE }))).at(
    0,
  );
  assert.ok(listing);
  const { trajectory } = await store.adapter.read(listing.session);

  const persisted = await store.persistedOutputs(listing, trajectory);

  assert.deepEqual(persisted, {
    outputs: [],
    diagnostics: [
      {
        code: 'missing_persisted_output',
        path: saved,
        message: 'the saved output of tool call toolu-big is gone',
      },
    ],
  });
});

/** Makes `<root>/projects/-work` and the session's `tool-results/` folder in it. */
async function project(root: string) {
  const folder = join(root, 'projects', '-work');
  const toolResults = join(folder, SESSION, 'tool-results');
  await mkdir(toolResults, { recursive: true });
  return { folder, toolResults };
}

/** Writes the session's main transcript in `<root>/projects/-work`. */
async function transcript(
  root: string,
  entries: Record<string, unknown>[],
): Promise<void> {
  await writeFile(
    join(root, 'projects', '-work', `${SESSION}.jsonl`),
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
  );
}

/** The preview Claude Code 2.1.332 keeps in the transcript for an output it saved to `path`. */
function preview(path: string): string {
  return `<persisted-output>\nOutput too large (60KB). Full output saved to: ${path}\n\nPreview (first 2KB):\n${FULL.slice(0, 2048)}\n...\n</persisted-output>`;
}

function bash(id: string) {
  return { type: 'tool_use', id, name: 'Bash', input: { command: 'big' } };
}

/** A prompt the user typed, as Claude Code 2.1.332 writes it. */
function typed(text: string) {
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: text },
    uuid: 'u-typed-1',
    timestamp: '2026-11-27T10:00:00.000Z',
    origin: { kind: 'human' },
    entrypoint: 'cli',
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.332',
  };
}

function assistant(messageId: string, content: Record<string, unknown>[]) {
  return {
    parentUuid: 'u-typed-1',
    isSidechain: false,
    message: {
      model: 'claude-opus-5-5',
      id: messageId,
      type: 'message',
      role: 'assistant',
      content,
      stop_reason: 'tool_use',
    },
    requestId: `req-${messageId}`,
    type: 'assistant',
    uuid: `u-${messageId}`,
    timestamp: '2026-11-27T10:00:01.000Z',
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.332',
  };
}

function toolResult(
  toolUseId: string,
  content: string,
  toolUseResult: unknown,
) {
  return {
    parentUuid: 'u-msg-1',
    isSidechain: false,
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          tool_use_id: toolUseId,
          type: 'tool_result',
          content,
          is_error: false,
        },
      ],
    },
    uuid: `u-result-${toolUseId}`,
    timestamp: '2026-11-27T10:00:02.000Z',
    toolUseResult,
    cwd: '/work',
    sessionId: SESSION,
    version: '2.1.332',
  };
}
