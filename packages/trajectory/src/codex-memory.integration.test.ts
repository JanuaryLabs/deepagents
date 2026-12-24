import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import { open } from '@zukhruf/sqlite-open';
import assert from 'node:assert/strict';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { CodexMemoryBank, CodexStore } from '@deepagents/trajectory';

const OLDER = '01a1c0a0-17fa-7391-bf50-b4ae0fb14929';
const NEWER = '01a1c0a0-17fa-7391-bf50-b4ae0fb14930';
const CHILD = '01a1c0a0-17fb-7000-8000-000000000001';
const STRANGER = '01a1c0a0-17fb-7000-8000-000000000002';
const ARCHIVED = '01a0fbf7-0000-7000-8000-000000000001';

/** `stage1_outputs` as Codex's `memory_migrations/0001_memories.sql` creates it. */
const SCHEMA = `CREATE TABLE stage1_outputs (
  thread_id TEXT PRIMARY KEY,
  source_updated_at INTEGER NOT NULL,
  raw_memory TEXT NOT NULL,
  rollout_summary TEXT NOT NULL,
  rollout_slug TEXT,
  generated_at INTEGER NOT NULL,
  usage_count INTEGER,
  last_usage INTEGER,
  selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
  selected_for_phase2_source_updated_at INTEGER
)`;

test('memories("v1") reads each row of memories_1.sqlite with its raw memory, newest first, times from Unix seconds', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  database(join(dir.path, 'memories_1.sqlite'), [
    row(OLDER, { sourceUpdatedAt: 1_784_000_000, rawMemory: 'older raw' }),
    row(NEWER, {
      sourceUpdatedAt: 1_785_000_000,
      rawMemory: 'newer raw',
      usageCount: 3,
      lastUsage: 1_786_000_000,
    }),
  ]);

  const { threads, diagnostics } = await new CodexStore({ root: dir.path })
    .memories('v1')
    .threads();

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(threads, [
    {
      version: 'v1',
      threadId: NEWER,
      rawMemory: 'newer raw',
      rolloutSummary: `summary of ${NEWER}`,
      slug: 'fix-the-test',
      sourceUpdatedAt: new Date(1_785_000_000_000),
      generatedAt: new Date(1_785_000_600_000),
      usageCount: 3,
      lastUsage: new Date(1_786_000_000_000),
    },
    {
      version: 'v1',
      threadId: OLDER,
      rawMemory: 'older raw',
      rolloutSummary: `summary of ${OLDER}`,
      slug: 'fix-the-test',
      sourceUpdatedAt: new Date(1_784_000_000_000),
      generatedAt: new Date(1_784_000_600_000),
      usageCount: 0,
      lastUsage: undefined,
    },
  ]);
});

test('memories("v2") reads memories_v2_1.sqlite into records without a raw memory, an empty slug as undefined', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  database(join(dir.path, 'memories_v2_1.sqlite'), [
    row(NEWER, { rawMemory: '', slug: '' }),
  ]);

  const { threads, diagnostics } = await new CodexStore({ root: dir.path })
    .memories('v2')
    .threads();

  assert.deepEqual(diagnostics, []);
  assert.deepEqual(threads, [
    {
      version: 'v2',
      threadId: NEWER,
      rolloutSummary: `summary of ${NEWER}`,
      slug: undefined,
      sourceUpdatedAt: new Date(1_785_000_000_000),
      generatedAt: new Date(1_785_000_600_000),
      usageCount: 0,
      lastUsage: undefined,
    },
  ]);
});

test('a bank whose database file is missing has no thread and no diagnostic', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const bank = new CodexMemoryBank({
    version: 'v1',
    database: join(dir.path, 'missing', 'memories_1.sqlite'),
    folder: join(dir.path, 'memories'),
  });

  const read = await bank.threads();

  assert.deepEqual(read, { threads: [], diagnostics: [] });
});

void test.each(
  [
    {
      name: 'a v1 row with an empty raw memory',
      fields: { rawMemory: '' },
      message: `thread ${NEWER}: a v1 row without its raw_memory`,
    },
    {
      name: 'a blank rollout summary',
      fields: { summary: ' \n' },
      message: `thread ${NEWER}: rollout_summary is missing or blank`,
    },
    {
      name: 'a source_updated_at stored as text',
      fields: { sourceUpdatedAt: '2026-11-20' },
      message: `thread ${NEWER}: source_updated_at or generated_at is not whole Unix seconds`,
    },
  ],
  ({ name, fields, message }) =>
    test(`${name} is an invalid_memory_row diagnostic, not a record`, async () => {
      await using dir = await new TemporaryFiles().directory('trajectory-');
      const path = join(dir.path, 'memories_1.sqlite');
      database(path, [row(NEWER, fields), row(OLDER)]);

      const { threads, diagnostics } = await new CodexStore({ root: dir.path })
        .memories('v1')
        .threads();

      assert.deepEqual(
        threads.map((thread) => thread.threadId),
        [OLDER],
      );
      assert.deepEqual(diagnostics, [
        { code: 'invalid_memory_row', path, message },
      ]);
    }),
);

test('summary() and handbook() read memory_summary.md and MEMORY.md from the bank folder', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await mkdir(join(dir.path, 'memories'));
  await writeFile(
    join(dir.path, 'memories', 'memory_summary.md'),
    'v1\nThe user ships on Fridays.\n',
  );
  await writeFile(
    join(dir.path, 'memories', 'MEMORY.md'),
    '# Handbook\n- Run the tests first.\n',
  );
  const bank = new CodexStore({ root: dir.path }).memories('v1');

  const [summary, handbook] = await Promise.all([
    bank.summary(),
    bank.handbook(),
  ]);

  assert.equal(summary, 'v1\nThe user ships on Fridays.\n');
  assert.equal(handbook, '# Handbook\n- Run the tests first.\n');
});

test('summary() and handbook() are undefined before Codex writes them', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const bank = new CodexStore({ root: dir.path }).memories('v2');

  const [summary, handbook] = await Promise.all([
    bank.summary(),
    bank.handbook(),
  ]);

  assert.equal(summary, undefined);
  assert.equal(handbook, undefined);
});

test('thread(id) finds a thread in sessions/ with the subagent it spawned, and not an unrelated thread of the same time', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const parent = await rollout(dir.path, 'sessions', NEWER, [meta(NEWER)]);
  const child = await rollout(dir.path, 'sessions', CHILD, [
    meta(CHILD, NEWER),
  ]);
  await rollout(dir.path, 'sessions', STRANGER, [meta(STRANGER)]);

  const thread = await new CodexStore({ root: dir.path }).thread(NEWER);

  assert.equal(thread?.threadId, NEWER);
  assert.deepEqual(thread.rolloutPaths, [parent]);
  assert.deepEqual(thread.subagents, [
    { threadId: CHILD, rolloutPaths: [child] },
  ]);
});

test('thread(id) finds a subagent spawned late in its parent run when Codex named the rollouts in a local time ahead of UTC', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const parentId = '01a1f866-0dfa-7000-8000-000000000001';
  const childId = '01a1f878-5e74-7000-8000-000000000002';
  const folder = join(dir.path, 'sessions', '2026', '11', '20');
  await mkdir(folder, { recursive: true });
  const parent = join(folder, `rollout-2026-11-20T13-00-00-${parentId}.jsonl`);
  const child = join(folder, `rollout-2026-11-20T13-20-00-${childId}.jsonl`);
  const parentMeta = meta(parentId);
  const childMeta = meta(childId, parentId);
  await writeFile(
    parent,
    `${JSON.stringify({ ...parentMeta, payload: { ...parentMeta.payload, timestamp: '2026-11-20T10:00:00.250Z' } })}\n`,
  );
  await writeFile(
    child,
    `${JSON.stringify({ ...childMeta, payload: { ...childMeta.payload, timestamp: '2026-11-20T10:20:00.500Z' } })}\n`,
  );
  await utimes(
    child,
    new Date('2026-11-20T10:25:00Z'),
    new Date('2026-11-20T10:25:00Z'),
  );
  await utimes(
    parent,
    new Date('2026-11-20T10:30:00Z'),
    new Date('2026-11-20T10:30:00Z'),
  );

  const thread = await new CodexStore({ root: dir.path }).thread(parentId);

  assert.deepEqual(thread?.subagents, [
    { threadId: childId, rolloutPaths: [child] },
  ]);
});

test('thread(id) finds an archived thread kept only as .jsonl.zst', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await mkdir(join(dir.path, 'sessions'));
  const archived = await rollout(
    dir.path,
    'archived_sessions',
    ARCHIVED,
    [meta(ARCHIVED)],
    { zst: true },
  );

  const thread = await new CodexStore({ root: dir.path }).thread(ARCHIVED);

  assert.deepEqual(thread?.rolloutPaths, [archived]);
});

test('thread(id) takes the .jsonl when Codex left its .jsonl.zst sibling beside it', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const plain = await rollout(dir.path, 'sessions', NEWER, [meta(NEWER)]);
  await rollout(dir.path, 'sessions', NEWER, [meta(NEWER)], { zst: true });

  const thread = await new CodexStore({ root: dir.path }).thread(NEWER);

  assert.deepEqual(thread?.rolloutPaths, [plain]);
});

test('thread(id) is undefined when no rollout names the thread', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, 'sessions', OLDER, [meta(OLDER)]);

  const thread = await new CodexStore({ root: dir.path }).thread(NEWER);

  assert.equal(thread, undefined);
});

test('citations(thread) reads the memory_citation of each agent message, paginated and legacy, one per entry', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(
    dir.path,
    'sessions',
    NEWER,
    [
      meta(NEWER),
      agentMessage({
        entries: [
          {
            path: 'MEMORY.md',
            lineStart: 1,
            lineEnd: 9,
            note: 'release state',
          },
          {
            path: 'rollout_summaries/fix.md',
            lineStart: 4,
            lineEnd: 4,
            note: 'the flaky test',
          },
        ],
        rolloutIds: [OLDER],
      }),
      {
        type: 'event_msg',
        payload: {
          type: 'agent_message',
          message: 'Done.',
          memory_citation: {
            entries: [
              { path: 'MEMORY.md', lineStart: 12, lineEnd: 14, note: '' },
            ],
            rolloutIds: [],
          },
        },
      },
    ],
    { zst: true },
  );
  const store = new CodexStore({ root: dir.path });
  const thread = await store.thread(NEWER);
  assert.ok(thread);

  const read = await store.memories('v1').citations(thread);

  assert.deepEqual(read, {
    citations: [
      {
        path: 'MEMORY.md',
        lineStart: 1,
        lineEnd: 9,
        note: 'release state',
        threadIds: [OLDER],
      },
      {
        path: 'rollout_summaries/fix.md',
        lineStart: 4,
        lineEnd: 4,
        note: 'the flaky test',
        threadIds: [OLDER],
      },
      {
        path: 'MEMORY.md',
        lineStart: 12,
        lineEnd: 14,
        note: '',
        threadIds: [],
      },
    ],
    diagnostics: [],
  });
});

test('citations(thread) is empty for a rollout whose messages cite no memory', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await rollout(dir.path, 'sessions', NEWER, [meta(NEWER), agentMessage(null)]);
  const store = new CodexStore({ root: dir.path });
  const thread = await store.thread(NEWER);
  assert.ok(thread);

  const read = await store.memories('v1').citations(thread);

  assert.deepEqual(read, { citations: [], diagnostics: [] });
});

test('a memory_citation entry without its lines is an invalid_memory_citation diagnostic', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await rollout(dir.path, 'sessions', NEWER, [
    meta(NEWER),
    agentMessage({
      entries: [{ path: 'MEMORY.md', note: 'no lines' }],
      rolloutIds: [],
    }),
  ]);
  const store = new CodexStore({ root: dir.path });
  const thread = await store.thread(NEWER);
  assert.ok(thread);

  const read = await store.memories('v1').citations(thread);

  assert.deepEqual(read, {
    citations: [],
    diagnostics: [
      {
        code: 'invalid_memory_citation',
        path,
        line: 2,
        message:
          'a memory_citation entry lacks path, lineStart, lineEnd or note',
      },
    ],
  });
});

interface Row {
  sourceUpdatedAt?: number | string;
  rawMemory?: string;
  summary?: string;
  slug?: string | null;
  usageCount?: number | null;
  lastUsage?: number | null;
}

function row(threadId: string, fields: Row = {}) {
  const sourceUpdatedAt = fields.sourceUpdatedAt ?? 1_785_000_000;
  return {
    threadId,
    sourceUpdatedAt,
    rawMemory: fields.rawMemory ?? `raw memory of ${threadId}`,
    summary: fields.summary ?? `summary of ${threadId}`,
    slug: fields.slug === undefined ? 'fix-the-test' : fields.slug,
    generatedAt:
      typeof sourceUpdatedAt === 'number' ? sourceUpdatedAt + 600 : 0,
    usageCount: fields.usageCount ?? null,
    lastUsage: fields.lastUsage ?? null,
  };
}

/** Writes a memory database with Codex's schema and the given rows. */
function database(path: string, rows: ReturnType<typeof row>[]): void {
  using db = open(path);
  db.exec(SCHEMA);
  const insert = db.prepare(
    `INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory,
       rollout_summary, rollout_slug, generated_at, usage_count, last_usage)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    insert.run(
      r.threadId,
      r.sourceUpdatedAt,
      r.rawMemory,
      r.summary,
      r.slug,
      r.generatedAt,
      r.usageCount,
      r.lastUsage,
    );
  }
}

/** Writes a rollout where Codex keeps it: `<root>/<folder>/2026/11/20/rollout-<time>-<thread id>.jsonl[.zst]`. */
async function rollout(
  root: string,
  folder: 'sessions' | 'archived_sessions',
  threadId: string,
  lines: Record<string, unknown>[],
  { zst = false }: { zst?: boolean } = {},
): Promise<string> {
  const name = `rollout-2026-11-20T10-00-00-${threadId}.jsonl${zst ? '.zst' : ''}`;
  const path = join(root, folder, '2026', '11', '20', name);
  await mkdir(dirname(path), { recursive: true });
  const text = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  await writeFile(path, zst ? zstdCompressSync(Buffer.from(text)) : text);
  return path;
}

/** A rollout's first line; a subagent's names its parent as Codex 0.167 does. */
function meta(threadId: string, parent?: string) {
  return {
    timestamp: '2026-11-20T10:00:00.000Z',
    type: 'session_meta',
    payload: {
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
  };
}

/** An `item_completed` agent message as a paginated rollout keeps it. */
function agentMessage(citation: Record<string, unknown> | null) {
  return {
    timestamp: '2026-11-20T10:00:05.000Z',
    type: 'event_msg',
    payload: {
      type: 'item_completed',
      thread_id: 'ignored',
      turn_id: 'turn-1',
      item: {
        type: 'AgentMessage',
        id: 'msg-1',
        content: [{ type: 'Text', text: 'Done.' }],
        memory_citation: citation,
      },
    },
  };
}
