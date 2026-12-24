import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { chmod, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ClaudeCodeAdapter, ClaudeCodeStore } from '@deepagents/trajectory';

/** chmod 000 cannot make a file unreadable to root, so these run only as another user. */
const runsAsRoot =
  process.getuid?.() === 0 &&
  'root reads every file, so chmod 000 cannot lock one';

const A = '7f1c2a90-0000-4000-8000-0000000000a1';
const B = '7f1c2a90-0000-4000-8000-0000000000b2';
const C = '7f1c2a90-0000-4000-8000-0000000000c3';

test('session(id) returns undefined for an id no project holds', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await transcript(dir.path, '-work-one', A);

  const store = new ClaudeCodeStore({ root: dir.path });

  assert.equal(await store.session(B), undefined);
});

test('session(id) finds the transcript in whichever project holds it', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await transcript(dir.path, '-work-one', A);
  const path = await transcript(dir.path, '-work-two', B);

  const session = await new ClaudeCodeStore({ root: dir.path }).session(B);

  assert.equal(session?.sessionId, B);
  assert.equal(session.transcriptPath, path);
});

test('sessions({ since }) lists main transcripts changed since the date, newest first, with no subagent files', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const old = await transcript(dir.path, '-work-one', A);
  const middle = await transcript(dir.path, '-work-one', B);
  const newest = await transcript(dir.path, '-work-two', C);
  const subagent = join(
    dir.path,
    'projects',
    '-work-one',
    B,
    'subagents',
    'agent-x1.jsonl',
  );
  await mkdir(dirname(subagent), { recursive: true });
  await writeFile(subagent, `${JSON.stringify(typed(B, 'sub'))}\n`);
  await touch(old, '2026-11-20T00:00:00Z');
  await touch(middle, '2026-11-25T00:00:00Z');
  await touch(newest, '2026-11-26T00:00:00Z');
  await touch(subagent, '2026-11-26T12:00:00Z');

  const listed = await Array.fromAsync(
    new ClaudeCodeStore({ root: dir.path }).sessions({
      since: new Date('2026-11-24T00:00:00Z'),
    }),
    ({ session }) => session.sessionId,
  );

  assert.deepEqual(listed, [B, C]);
});

test("sessions({ since }) lists a session whose only change since the date is a subagent transcript, with that transcript's mtime as changed", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const main = await transcript(dir.path, '-work-one', A);
  const subagent = join(
    dir.path,
    'projects',
    '-work-one',
    A,
    'subagents',
    'agent-x1.jsonl',
  );
  await mkdir(dirname(subagent), { recursive: true });
  await writeFile(subagent, `${JSON.stringify(typed(A, 'sub'))}\n`);
  await touch(main, '2026-11-20T00:00:00Z');
  await touch(subagent, '2026-11-26T12:00:00Z');

  const listed = await Array.fromAsync(
    new ClaudeCodeStore({ root: dir.path }).sessions({
      since: new Date('2026-11-24T00:00:00Z'),
    }),
    ({ id, changed }) => [id, changed.toISOString()],
  );

  assert.deepEqual(listed, [[A, '2026-11-26T12:00:00.000Z']]);
});

test('sessions() reads no transcript content: a transcript that is not JSON is listed with only its session, id and change time', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = join(dir.path, 'projects', '-work-one', `${A}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'not json at all\n');
  await touch(path, '2026-11-26T00:00:00Z');

  const listed = await Array.fromAsync(
    new ClaudeCodeStore({ root: dir.path }).sessions({
      since: new Date('2026-11-01T00:00:00Z'),
    }),
  );

  assert.deepEqual(
    listed.map(({ session, ...rest }) => [session.sessionId, rest]),
    [[A, { id: A, changed: new Date('2026-11-26T00:00:00Z') }]],
  );
});

test('sessionInfo() gives the first cwd the transcript records, and headless for a first entrypoint of sdk-cli only', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const write = async (id: string, entrypoint: string, iso: string) => {
    const path = join(dir.path, 'projects', '-work-one', `${id}.jsonl`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      [
        { type: 'permission-mode', permissionMode: 'default', sessionId: id },
        { ...typed(id, 'first'), cwd: `/work/${id}`, entrypoint },
        {
          ...typed(id, 'later'),
          uuid: 'u-later',
          cwd: '/work/later',
          entrypoint: 'cli',
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n',
    );
    await touch(path, iso);
  };
  await write(A, 'sdk-cli', '2026-11-27T00:00:00Z');
  await write(B, 'cli', '2026-11-26T00:00:00Z');
  const store = new ClaudeCodeStore({ root: dir.path });

  const infos = await Array.fromAsync(
    store.sessions({ since: new Date('2026-11-01T00:00:00Z') }),
    async (listing) => [listing.id, await store.sessionInfo(listing)],
  );

  assert.deepEqual(infos, [
    [A, { cwd: `/work/${A}`, headless: true }],
    [B, { cwd: `/work/${B}`, headless: false }],
  ]);
});

test("sessionInfo() finds a cwd that only an entry past the transcript's first 64 KB records", async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await transcript(dir.path, '-work-one', A, [
    {
      type: 'file-history-snapshot',
      messageId: 'm-1',
      snapshot: { trackedFileBackups: { 'a.ts': 'x'.repeat(70 * 1024) } },
    },
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (
    await Array.fromAsync(
      store.sessions({ since: new Date('2026-11-01T00:00:00Z') }),
    )
  ).at(0);
  assert.ok(listing);

  const info = await store.sessionInfo(listing);

  assert.deepEqual(info, { cwd: '/work', headless: false });
});

test('sessionInfo() of a transcript that records no cwd and no entrypoint gives neither, so an unknown launcher is not read as a person', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = join(dir.path, 'projects', '-work-one', `${A}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  const bare = Object.fromEntries(
    Object.entries(typed(A, 'first')).filter(
      ([key]) => key !== 'cwd' && key !== 'entrypoint',
    ),
  );
  await writeFile(
    path,
    [{ type: 'permission-mode', permissionMode: 'default', sessionId: A }, bare]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (
    await Array.fromAsync(
      store.sessions({ since: new Date('2026-11-01T00:00:00Z') }),
    )
  ).at(0);
  assert.ok(listing);

  const info = await store.sessionInfo(listing);

  assert.deepEqual(info, {});
});

test('sessionInfo() of a session whose transcript was deleted after its listing rejects with ENOENT', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await transcript(dir.path, '-work-one', A);
  const store = new ClaudeCodeStore({ root: dir.path });
  const listing = (
    await Array.fromAsync(
      store.sessions({ since: new Date('2026-11-01T00:00:00Z') }),
    )
  ).at(0);
  assert.ok(listing);
  await rm(path);

  const info = store.sessionInfo(listing);

  await assert.rejects(info, { code: 'ENOENT', path });
});

test(
  'a transcript the process cannot read is still listed, and its sessionInfo() rejects with EACCES',
  { skip: runsAsRoot },
  async () => {
    await using dir = await new TemporaryFiles().directory('trajectory-');
    const locked = await transcript(dir.path, '-work-one', A);
    await touch(locked, '2026-11-26T00:00:00Z');
    await chmod(locked, 0o000);

    try {
      const store = new ClaudeCodeStore({ root: dir.path });
      const listed = await Array.fromAsync(
        store.sessions({ since: new Date('2026-11-01T00:00:00Z') }),
      );

      assert.deepEqual(
        listed.map(({ id }) => id),
        [A],
      );
      const listing = listed.at(0);
      assert.ok(listing);
      await assert.rejects(store.sessionInfo(listing), {
        code: 'EACCES',
        path: locked,
      });
    } finally {
      await chmod(locked, 0o600);
    }
  },
);

test('listing a store whose root holds no projects folder rejects with ENOENT', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');

  const listing = Array.fromAsync(
    new ClaudeCodeStore({ root: dir.path }).sessions({
      since: new Date('2026-11-01T00:00:00Z'),
    }),
  );

  await assert.rejects(listing, {
    code: 'ENOENT',
    path: join(dir.path, 'projects'),
  });
});

test('listing a store whose root does not exist rejects with ENOENT', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const root = join(dir.path, 'missing');

  const listing = Array.fromAsync(
    new ClaudeCodeStore({ root }).sessions({
      since: new Date('2026-11-01T00:00:00Z'),
    }),
  );

  await assert.rejects(listing, {
    code: 'ENOENT',
    path: join(root, 'projects'),
  });
});

test('a store whose projects folder is empty lists nothing', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await mkdir(join(dir.path, 'projects'));

  const listed = await Array.fromAsync(
    new ClaudeCodeStore({ root: dir.path }).sessions({
      since: new Date('2026-11-01T00:00:00Z'),
    }),
    ({ session }) => session.sessionId,
  );

  assert.deepEqual(listed, []);
});

test('chain() follows derived-from back across projects whatever its via, oldest first, and a resume that names itself ends it', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const first = await transcript(dir.path, '-work-one', A);
  const second = await transcript(dir.path, '-work-two', B, [
    derivedFrom(B, A, 'resume'),
  ]);
  const third = await transcript(dir.path, '-work-two', C, [
    derivedFrom(C, B, 'clear'),
    derivedFrom(C, C, 'resume'),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });

  const latest = await store.session(C);
  assert.ok(latest);
  const { segments, missing } = await store.chain(latest);

  assert.deepEqual(missing, []);
  assert.deepEqual(
    segments.map(({ session, run }) => [session.transcriptPath, run]),
    [
      [first, { id: A, continuedBy: second }],
      [second, { id: A, continuedBy: third }],
      [third, { id: A }],
    ],
  );
  const adapter = new ClaudeCodeAdapter();
  const read = await Promise.all(
    segments.map(({ session, run }) => adapter.read(session, { run })),
  );
  assert.deepEqual(
    read.map(({ trajectory }) => [
      trajectory.session_id,
      trajectory.continued_trajectory_ref,
    ]),
    [
      [A, second],
      [A, third],
      [A, undefined],
    ],
  );
});

test('chain() of a session with no derived-from is that session alone', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await transcript(dir.path, '-work-one', A);
  const store = new ClaudeCodeStore({ root: dir.path });
  const session = await store.session(A);
  assert.ok(session);

  const { segments, missing } = await store.chain(session);

  assert.deepEqual(
    segments.map(({ session }) => session.transcriptPath),
    [path],
  );
  assert.deepEqual(missing, []);
});

test('chain().missing names each id the chain points to whose transcript is gone', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = await transcript(dir.path, '-work-one', B, [
    derivedFrom(B, A, 'clear'),
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const session = await store.session(B);
  assert.ok(session);

  const { segments, missing } = await store.chain(session);

  assert.deepEqual(
    segments.map(({ session }) => session.transcriptPath),
    [path],
  );
  assert.deepEqual(missing, [A]);
});

/** Writes `<root>/projects/<project>/<id>.jsonl` with one typed prompt and the given entries before it. */
async function transcript(
  root: string,
  project: string,
  id: string,
  before: Record<string, unknown>[] = [],
): Promise<string> {
  const path = join(root, 'projects', project, `${id}.jsonl`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    [...before, typed(id, `prompt of ${id}`)]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );
  return path;
}

/** The link Claude Code writes into a new transcript after a /clear or a resume. */
function derivedFrom(sessionId: string, from: string, via: string) {
  return {
    type: 'derived-from',
    v: 1,
    sessionId,
    sessions: [{ type: 'claude_code_session', id: from, via }],
  };
}

/** A prompt the user typed, as Claude Code 2.1.332 writes it. */
function typed(sessionId: string, text: string) {
  return {
    parentUuid: null,
    isSidechain: false,
    type: 'user',
    message: { role: 'user', content: text },
    uuid: `u-${sessionId}`,
    timestamp: '2026-11-27T10:00:00.000Z',
    origin: { kind: 'human' },
    entrypoint: 'cli',
    cwd: '/work',
    sessionId,
    version: '2.1.332',
  };
}

async function touch(path: string, iso: string): Promise<void> {
  const time = new Date(iso);
  await utimes(path, time, time);
}

test('chain() follows every session one derived-from entry names', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const a = await transcript(dir.path, '-work-one', A);
  const b = await transcript(dir.path, '-work-one', B);
  const c = await transcript(dir.path, '-work-one', C, [
    {
      type: 'derived-from',
      v: 1,
      sessionId: C,
      sessions: [
        { type: 'claude_code_session', id: A, via: 'clear' },
        { type: 'claude_code_session', id: B, via: 'clear' },
      ],
    },
  ]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const latest = await store.session(C);
  assert.ok(latest);

  const { segments, missing } = await store.chain(latest);

  assert.deepEqual(missing, []);
  assert.deepEqual(
    segments.map(({ session }) => session.transcriptPath).toSorted(),
    [a, b, c].toSorted(),
  );
  assert.equal(segments.at(-1)?.session.transcriptPath, c);
});

test('chain() takes the transcript beside the current one when two projects hold the same id', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  await transcript(dir.path, '-work-one', A);
  const beside = await transcript(dir.path, '-work-two', A);
  await transcript(dir.path, '-work-two', B, [derivedFrom(B, A, 'clear')]);
  const store = new ClaudeCodeStore({ root: dir.path });
  const latest = await store.session(B);
  assert.ok(latest);
  assert.ok(latest.transcriptPath.includes('-work-two'));

  const { segments } = await store.chain(latest);

  assert.equal(segments[0]?.session.transcriptPath, beside);
});
