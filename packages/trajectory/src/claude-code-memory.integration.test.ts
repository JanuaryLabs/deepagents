import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  ClaudeCodeMemoryFolder,
  ClaudeCodeStore,
} from '@deepagents/trajectory';

const SESSION = '7f1c2a90-0000-4000-8000-0000000000a1';

const nested = `---
name: nested memory
description: a memory in the current template
metadata:
  node_type: memory
  type: feedback
  originSessionId: ${SESSION}
  modified: 2026-12-03T11:07:15.040Z
---

The body.
`;

const flat = `---
name: flat memory
description: a memory in the older template
type: project
originSessionId: ${SESSION}
modified: 2026-11-20T08:00:00.000Z
---
Flat body.
`;

test('a memory in the current template reads its type from metadata', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(dir.path, 'a.md', nested);

  const { memories, diagnostics } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.deepEqual(diagnostics, []);
  assert.equal(memories.length, 1);
  assert.equal(memories[0]?.path, join(dir.path, 'a.md'));
  assert.equal(memories[0]?.name, 'nested memory');
  assert.equal(memories[0]?.description, 'a memory in the current template');
  assert.equal(memories[0]?.type, 'feedback');
  assert.equal(memories[0]?.layout, 'metadata');
  assert.equal(memories[0]?.body, '\nThe body.\n');
});

test('a memory in the older template reads its type from the top level', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(dir.path, 'a.md', flat);

  const { memories } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.equal(memories[0]?.type, 'project');
  assert.equal(memories[0]?.layout, 'flat');
  assert.equal(memories[0]?.body, 'Flat body.\n');
});

void test.each(
  [
    { layout: 'metadata', text: nested, modified: '2026-12-03T11:07:15.040Z' },
    { layout: 'flat', text: flat, modified: '2026-11-20T08:00:00.000Z' },
  ],
  ({ layout, text, modified }) =>
    test(`originSessionId and modified are read in the ${layout} layout, and modified is a Date`, async () => {
      await using dir = await new TemporaryFiles().directory('trajectory-');
      await file(dir.path, 'a.md', text);

      const { memories } = await new ClaudeCodeMemoryFolder({
        path: dir.path,
      }).read();

      assert.equal(memories[0]?.originSessionId, SESSION);
      assert.ok(memories[0]?.modified instanceof Date);
      assert.equal(memories[0]?.modified.toISOString(), modified);
    }),
);

test('a memory the CLI never stamped has no originSessionId and no modified', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(
    dir.path,
    'a.md',
    '---\nname: n\ndescription: d\ntype: user\n---\nbody\n',
  );

  const { memories } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.equal(memories[0]?.originSessionId, undefined);
  assert.equal(memories[0]?.modified, undefined);
});

test('a file that opens with a byte order mark reads as a memory', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(dir.path, 'a.md', `\uFEFF${nested}`);

  const { memories, diagnostics } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.deepEqual(diagnostics, []);
  assert.equal(memories[0]?.name, 'nested memory');
});

test('the frontmatter keeps the keys the record does not name', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(
    dir.path,
    'a.md',
    '---\nname: n\ndescription: d\nclaudeCodeItem: 42\nmetadata:\n  type: user\n  node_type: memory\n---\nbody\n',
  );

  const { memories } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.deepEqual(memories[0]?.frontmatter, {
    name: 'n',
    description: 'd',
    claudeCodeItem: 42,
    metadata: { type: 'user', node_type: 'memory' },
  });
});

void test.each(
  [
    {
      claim: 'invalid YAML',
      text: '---\nname: n\ndescription: "unclosed\ntype: user\n---\nbody\n',
      code: 'invalid_memory_frontmatter',
    },
    {
      claim: 'no fence',
      text: 'name: n\ndescription: d\ntype: user\n',
      code: 'invalid_memory_frontmatter',
    },
    {
      claim: 'a type outside the four',
      text: '---\nname: n\ndescription: d\ntype: note\n---\nbody\n',
      code: 'invalid_memory_field',
    },
    {
      claim: 'no name',
      text: '---\ndescription: d\ntype: user\n---\nbody\n',
      code: 'invalid_memory_field',
    },
    {
      claim: 'an empty description',
      text: '---\nname: n\ndescription: ""\ntype: user\n---\nbody\n',
      code: 'invalid_memory_field',
    },
  ],
  ({ claim, text, code }) =>
    test(`a file with ${claim} is a ${code} diagnostic, never a record`, async () => {
      await using dir = await new TemporaryFiles().directory('trajectory-');
      const path = await file(dir.path, 'bad.md', text);
      await file(dir.path, 'good.md', nested);

      const { memories, diagnostics } = await new ClaudeCodeMemoryFolder({
        path: dir.path,
      }).read();

      assert.deepEqual(
        memories.map((memory) => memory.path),
        [join(dir.path, 'good.md')],
      );
      assert.deepEqual(
        diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.path]),
        [[code, path]],
      );
    }),
);

test('MEMORY.md is the index, never a memory, and other MEMORY*.md files are neither', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const index = '- [Nested](a.md) — a memory\n';
  const indexPath = await file(dir.path, 'MEMORY.md', index);
  await file(dir.path, 'MEMORY.old.md', index);
  await file(dir.path, 'a.md', nested);

  const read = await new ClaudeCodeMemoryFolder({ path: dir.path }).read();

  assert.deepEqual(
    read.memories.map((memory) => memory.name),
    ['nested memory'],
  );
  assert.deepEqual(read.diagnostics, []);
  assert.equal(read.index?.path, indexPath);
  assert.equal(read.index?.text, index);
});

test('a folder with no MEMORY.md has no index', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(dir.path, 'a.md', nested);

  const { index } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.equal(index, undefined);
});

test('the loaded part of the index is its first 200 lines', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const lines = Array.from({ length: 250 }, (_, i) => `- line ${i + 1}`);
  await file(dir.path, 'MEMORY.md', `${lines.join('\n')}\n`);

  const { index } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.equal(index?.loaded, lines.slice(0, 200).join('\n'));
});

test('the loaded part of the index stops at the last line end before 25,000 characters', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const lines = Array.from({ length: 100 }, () => 'x'.repeat(299));
  await file(dir.path, 'MEMORY.md', lines.join('\n'));

  const { index } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.equal(index?.loaded, lines.slice(0, 83).join('\n'));
});

test('files in subfolders are not memories', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await file(dir.path, 'a.md', nested);
  await file(dir.path, 'team/shared.md', flat);
  await file(dir.path, 'logs/2026-12-03.md', 'not frontmatter');

  const { memories, diagnostics } = await new ClaudeCodeMemoryFolder({
    path: dir.path,
  }).read();

  assert.deepEqual(
    memories.map((memory) => memory.path),
    [join(dir.path, 'a.md')],
  );
  assert.deepEqual(diagnostics, []);
});

test('memoryFolders() lists the memory folder of each project that has one', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const memory = join(dir.path, 'projects', '-work-one', 'memory');
  await file(memory, 'a.md', nested);
  await file(
    join(dir.path, 'projects', '-work-two'),
    `${SESSION}.jsonl`,
    '{}\n',
  );

  const listed = await Array.fromAsync(
    new ClaudeCodeStore({ root: dir.path }).memoryFolders(),
    ({ project, folder }) => [project, folder.path],
  );

  assert.deepEqual(listed, [['-work-one', memory]]);
});

async function file(folder: string, name: string, text: string) {
  const path = join(folder, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}
