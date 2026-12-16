# eve 1.16.0 backbone probe: regenerate the last reply (server side), backlog #7360

Date 2026-12-16. Base: step 1 setup (`eve-backbone-probe.md` "Step 1"), copied to `eve-probe-regen`, own database `probe_regen`, `WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-regen`, A = `eve start` :4111, B = `eve start --no-schedules` :4112, offline AI SDK mock model. Every claim below marked **probed** came from a run against those two processes; **read** means eve source/docs only.

## Verdict

| Route                                                                                                                                                         | Works?           | Session id  | Earlier tool parts                               | defineState           | Sandbox files                     | once() approval                                        | Cost to our layer                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------- | ------------------------------------------------ | --------------------- | --------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Fork: new session seeded with `history` (`from(addr).send(msg, { auth, history })`)                                                                        | yes (probed)     | **changes** | kept (probed: model saw tool-call + tool-result) | **lost** (`writes:0`) | **lost** (`NO_FILE`, new sandbox) | **lost** (approval asked again)                        | map conversation id -> current eve session; rebuild history from eve's stream; pass the exact `SessionAuthContext` or the caller loses eve-channel membership (404)                                                 |
| B. In place: `experimental.compaction` strategy drops the previous exchange when a "regen" mark exists, route re-sends the last user text to the same session | **yes (probed)** | **kept**    | kept (probed)                                    | **kept** (`writes:1`) | **kept** (`notes: alpha`)         | **kept** (`clearedBy: {policy:"approval"}`, no prompt) | a regen mark keyed by session id in our store; the append-only stream still holds the superseded turn and a `context.* kind:"compaction"` pair, so our history loader must hide the old turn; API is `experimental` |
| C. Native regenerate in 1.16                                                                                                                                  | **no**           | -           | -                                                | -                     | -                                 | -                                                      | eve's own AI SDK UI-message handler refuses it (read, below)                                                                                                                                                        |

**Best route: B.** It is the only one that regenerates in the same session and keeps state, sandbox and remembered approvals, which is what `engine.rewind` gives us today. A is the documented "fork" pattern and loses every per-session asset; it fits "branch into a new conversation", not "retry the last reply".

## C. Nothing native (read)

- `grep -rniE 'regenerat|rewind|truncat'` over `node_modules/eve/docs`: no regenerate/edit/rewind of history. "rewind" only means re-reading the stream from `startIndex=0`. Session controls stay send, respond, cancel, compact, clear, end (+ `reply()` = post an agent reply without a model call, `prewarm()`), per `dist/src/shared/session.d.ts` `Session`.
- `dist/src/hosts/runtime/ui-message-stream.js` (exports `createUIMessageHandler, toUIMessageStreamResponse, toUIMessages`; used by `framework/adapters/next/runtime.js`), eve's own bridge for AI SDK `useChat`:
  `if(l.body.trigger==='regenerate-message') return jsonError(400,'Message regeneration is not supported on durable eve sessions.')`
  So Meddit's `useChat().regenerate()` against eve's AI SDK bridge gets a 400; the gap is ours to fill.
- `docs/patterns/fork-conversations-into-new-threads.md` "Fork from an earlier point": "slice `ctx.messages` before converting it" = route A, inside a tool.
- `docs/guides/upgrade/saved-history.md`: "Keep code that enforces your own rules ... product UI such as composers, branches, and sharing." Branching is declared app-owned.

## Setup deltas vs step 1

- Connection budget: container `max_connections=100`; 4 parallel probes held 80+ (20 pool each) and my first `psql` got `FATAL: sorry, too many clients already`. My copy: `probe-world/index.js` pool `max: Number(process.env.PROBE_PG_POOL_MAX ?? 20)` and `createPostgresWorld({ pool, deploymentId, queueConcurrency: Number(process.env.PROBE_QUEUE_CONCURRENCY ?? 50) })`; env `PROBE_PG_POOL_MAX=3`, `PROBE_QUEUE_CONCURRENCY=6` -> 5 connections per process (measured in `pg_stat_activity`). Worked fine for this probe.
- `CREATE DATABASE probe_regen`; `npx --package @workflow/world-postgres bootstrap` (37 migrations + graphile); table `probe_regen_requests(session_id text primary key, created_at timestamptz default now())` for route B's mark.
- `start.sh` ports 4111/4112.

### env.sh

```sh
# Runtime env for the regen probe (own database probe_regen, own deployment id).
export PROBE_PG_URL=postgres://world:world@127.0.0.1:55439/probe_regen
export WORKFLOW_POSTGRES_URL=$PROBE_PG_URL   # only for the bootstrap CLI
export WORKFLOW_POSTGRES_DEPLOYMENT_ID=eve-probe-regen
export WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS=30
export PROBE_BASIC_PASSWORD=probe-secret
export PROBE_PG_POOL_MAX=3
export PROBE_QUEUE_CONCURRENCY=6
```

### `agent/agent.ts`

```ts
import { defineAgent } from 'eve';

import { regenStrategy } from './lib/regen-strategy.ts';
import { mockModel } from './mock-model.ts';

export default defineAgent({
  model: mockModel,
  modelContextWindowTokens: 64_000,
  experimental: {
    workflow: { world: 'probe-world' },
    compaction: regenStrategy,
  },
});
```

### `agent/mock-model.ts`

```ts
import { MockLanguageModelV4, convertArrayToReadableStream } from 'ai/test';

// Deterministic offline model. Rules, from the last user text:
// - "write:<x>" -> call tool write_note {text:x}; "inspect" -> call tool inspect {}.
// - after a tool result -> text naming the tool result.
// Every text reply ends with a summary of the prompt the model saw: role:partTypes per message.
let calls = 0;
type Msg = { role: string; content: unknown };
const textOf = (m: Msg) =>
  typeof m.content === 'string'
    ? m.content
    : (m.content as Array<{ type: string; text?: string }>)
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('');
const summary = (prompt: Msg[]) =>
  prompt
    .filter((m) => m.role !== 'system')
    .map((m) => {
      if (typeof m.content === 'string')
        return `${m.role}[${m.content.slice(0, 24)}]`;
      const parts = m.content as Array<{
        type: string;
        text?: string;
        toolName?: string;
      }>;
      return `${m.role}{${parts.map((p) => (p.type === 'text' ? `text:${(p.text ?? '').slice(0, 24)}` : `${p.type}:${p.toolName ?? ''}`)).join(',')}}`;
    })
    .join(' | ');

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};

export const mockModel = new MockLanguageModelV4({
  provider: 'probe',
  modelId: 'probe-mock',
  doStream: async (options: { prompt: Msg[] }) => {
    calls += 1;
    const prompt = options.prompt;
    const last = prompt[prompt.length - 1]!;
    const tag = `#${calls} pid ${process.pid} port ${process.env.PORT ?? '?'}`;
    if (last.role === 'user') {
      const text = textOf(last);
      const write = /write:(\S+)/.exec(text);
      const toolName = write
        ? 'write_note'
        : text.includes('inspect')
          ? 'inspect'
          : undefined;
      if (toolName) {
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: `call_${calls}_${Date.now()}`,
              toolName,
              input: JSON.stringify(write ? { text: write[1] } : {}),
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
              usage,
            },
          ]),
        };
      }
    }
    let reply = `reply ${tag}`;
    if (last.role === 'tool') {
      const parts = last.content as Array<{
        type: string;
        toolName: string;
        output: unknown;
      }>;
      reply += ` after ${parts.map((p) => `${p.toolName}=${JSON.stringify(p.output)}`).join(';')}`;
    }
    reply += ` || saw: ${summary(prompt)}`;
    return {
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: reply },
        { type: 'text-end', id: 't1' },
        {
          type: 'finish',
          finishReason: { unified: 'stop', raw: 'stop' },
          usage,
        },
      ]),
    };
  },
});
```

### `agent/lib/notes-state.ts`

```ts
import { defineState } from 'eve/context';

export const notesState = defineState('probe.notes', () => ({
  writes: 0,
  last: '',
}));
```

### `agent/tools/write_note.ts`

```ts
import { defineTool } from 'eve/tools';
import { once } from 'eve/tools/approval';
import { z } from 'zod';

import { notesState } from '../lib/notes-state';

export default defineTool({
  description: 'Write a note to the sandbox and count it in session state.',
  inputSchema: z.object({ text: z.string() }),
  approval: once(),
  async execute({ text }, ctx) {
    const sandbox = await ctx.getSandbox();
    await sandbox.run({ command: `echo ${JSON.stringify(text)} >> notes.txt` });
    notesState.update((s) => ({ writes: s.writes + 1, last: text }));
    return { wrote: text, session: ctx.session.id };
  },
});
```

### `agent/tools/inspect.ts`

```ts
import { defineTool } from 'eve/tools';
import { z } from 'zod';

import { notesState } from '../lib/notes-state';

export default defineTool({
  description: 'Report session state and the sandbox notes file.',
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    const sandbox = await ctx.getSandbox();
    const res = await sandbox.run({
      command: 'cat notes.txt 2>/dev/null || echo NO_FILE',
    });
    return {
      session: ctx.session.id,
      state: notesState.get(),
      notes: res.stdout.trim(),
    };
  },
});
```

### `agent/lib/regen-strategy.ts`

```ts
import type { CompactionStrategy } from 'eve/experimental/compaction';
import { pool } from 'probe-world';

// Route B: in-place regenerate. A pending row for the session means "the user message that just
// arrived re-asks the previous one": drop the previous user message and everything after it up to
// the new one (the old reply, its tool calls and results). Anything else: keep the history.
export const regenStrategy: CompactionStrategy = async (ctx, below) => {
  const { rows } = await pool.query(
    'DELETE FROM probe_regen_requests WHERE session_id = $1 RETURNING session_id',
    [ctx.session.id],
  );
  if (rows.length === 0) return below();
  const h = ctx.history;
  const userIdx = h.flatMap((m, i) =>
    m.role === 'user' && (m as { kind?: string }).kind === 'user' ? [i] : [],
  );
  console.log(
    `[regen-strategy] session=${ctx.session.id} requested=${ctx.requested} len=${h.length} userIdx=${JSON.stringify(userIdx)} roles=${h.map((m) => `${m.role}/${(m as { kind?: string }).kind ?? '-'}`).join(',')}`,
  );
  if (userIdx.length < 2) return undefined;
  const prev = userIdx[userIdx.length - 2]!;
  const latest = userIdx[userIdx.length - 1]!;
  const next = [...h.slice(0, prev), ...h.slice(latest)];
  console.log(
    `[regen-strategy] dropped ${latest - prev} messages, new len=${next.length}`,
  );
  return next;
};
```

### `agent/channels/regen.ts`

```ts
import { POST, defineChannel } from 'eve/channels';
import { pool } from 'probe-world';

// The SessionAuthContext the eve channel's httpBasic strategy builds, so eve-channel members match.
const auth = {
  attributes: {},
  authenticator: 'http-basic' as const,
  principalId: 'probe',
  principalType: 'user' as const,
};

type Ev = { type: string; data?: Record<string, unknown> };

// Reads the stored stream of a session (follow: false) and returns it as events.
async function readEvents(session: {
  stream(o: { follow: boolean }): AsyncIterable<unknown>;
}) {
  const out: Ev[] = [];
  for await (const e of session.stream({ follow: false })) out.push(e as Ev);
  return out;
}

export default defineChannel({
  routes: [
    // Debug: dump the stored events of a session.
    POST(
      '/eve/v1/regen/:sessionId/events',
      async (_req, { attachSession, params }) =>
        Response.json(
          await readEvents(attachSession(params.sessionId!) as never),
        ),
    ),
    // Route A: fork. Body: { history, message } built by the caller from the events.
    POST('/eve/v1/regen/:sessionId/fork', async (req, { from, params }) => {
      const body = (await req.json()) as {
        history: unknown[];
        message: string;
        address: string;
      };
      try {
        const delivery = await from(body.address).send(body.message, {
          auth,
          history: body.history as never,
        });
        return Response.json({ ok: true, from: params.sessionId, delivery });
      } catch (error) {
        return Response.json(
          { ok: false, name: (error as Error).name, error: String(error) },
          { status: 400 },
        );
      }
    }),
    // Debug: send a message to any session (the fork from the first build has no eve-channel member).
    POST(
      '/eve/v1/regen/:sessionId/send',
      async (req, { attachSession, params }) => {
        const body = (await req.json()) as {
          message?: string;
          answers?: unknown[];
        };
        const s = attachSession(params.sessionId!);
        const delivery = body.answers
          ? await s.respond(body.answers as never, { auth })
          : await s.send(body.message!, { auth });
        return Response.json({ ok: true, delivery });
      },
    ),
    // Route B: in place. Mark the session, then re-send the last user text to the same session.
    POST(
      '/eve/v1/regen/:sessionId/inplace',
      async (req, { attachSession, params }) => {
        const body = (await req.json()) as { message: string };
        await pool.query(
          'INSERT INTO probe_regen_requests(session_id) VALUES ($1) ON CONFLICT DO NOTHING',
          [params.sessionId],
        );
        const delivery = await attachSession(params.sessionId!).send(
          body.message,
          { auth },
        );
        return Response.json({ ok: true, delivery });
      },
    ),
  ],
});
```

### `agent/channels/eve.ts`

```ts
import { httpBasic } from 'eve/channels/auth';
import { eveChannel } from 'eve/channels/eve';

export default eveChannel({
  auth: [
    httpBasic({
      username: 'probe',
      password: process.env.PROBE_BASIC_PASSWORD ?? '',
    }),
  ],
});
```

### `probe-world/index.js`

```ts
import { createWorld as createPostgresWorld } from '@workflow/world-postgres';
import pg from 'pg';

// The host owns the pool; the world borrows it (world-postgres never ends a
// pool it was given).
export const pool = new pg.Pool({
  connectionString: process.env.PROBE_PG_URL,
  max: Number(process.env.PROBE_PG_POOL_MAX ?? 20),
  application_name: `eve-probe-${process.env.PORT ?? 'x'}`,
});

export function createWorld() {
  console.log(
    `[probe-world] createWorld on host pg.Pool pid=${process.pid} deploymentId=${process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID}`,
  );
  return createPostgresWorld({
    pool,
    deploymentId: process.env.WORKFLOW_POSTGRES_DEPLOYMENT_ID,
    queueConcurrency: Number(process.env.PROBE_QUEUE_CONCURRENCY ?? 50),
  });
}
export default createWorld;
```

### `scripts/dump.mjs`

```ts
// Prints a session's stored stream as one line per fact: node scripts/dump.mjs <port> <sessionId>
const [port, sid] = process.argv.slice(2);
const auth = 'Basic ' + Buffer.from('probe:probe-secret').toString('base64');
const res = await fetch(
  `http://127.0.0.1:${port}/eve/v1/session/${sid}/stream?startIndex=0&follow=false`,
  { headers: { authorization: auth } },
);
for (const line of (await res.text()).split('\n').filter(Boolean)) {
  const e = JSON.parse(line);
  for (const f of e.facts ?? [])
    console.log(f.type, JSON.stringify(f.data).slice(0, 400));
}
```

### `scripts/regen-fork.mjs`

```ts
// Route A: regenerate the last reply by forking into a new session seeded with the transcript
// minus the last exchange. node scripts/regen-fork.mjs <port> <sessionId> <address>
const [port, sid, address] = process.argv.slice(2);
const auth = 'Basic ' + Buffer.from('probe:probe-secret').toString('base64');
const base = `http://127.0.0.1:${port}`;
const res = await fetch(
  `${base}/eve/v1/session/${sid}/stream?startIndex=0&follow=false`,
  { headers: { authorization: auth } },
);
const facts = (await res.text())
  .split('\n')
  .filter(Boolean)
  .flatMap((l) => JSON.parse(l).facts ?? []);

// Fold facts into user/assistant turns (what our layer would do from eve's stream).
const turns = []; // { user: text, assistant: parts[] }
const calls = new Map();
for (const f of facts) {
  const d = f.data;
  if (f.type === 'delivery.consumed' && d.parts.length > 0) {
    turns.push({
      user: d.parts
        .filter((p) => p.kind === 'text')
        .map((p) => p.text)
        .join(''),
      assistant: [],
    });
  } else if (f.type === 'call.requested') {
    calls.set(d.callId, {
      type: 'tool',
      name: d.capability.name,
      input: d.input,
    });
  } else if (f.type === 'call.settled') {
    const part = calls.get(d.callId);
    turns
      .at(-1)
      .assistant.push(
        d.outcome === 'completed'
          ? { ...part, output: d.output }
          : { ...part, error: String(d.outcome) },
      );
  } else if (
    f.type === 'content.completed' &&
    d.kind === 'text' &&
    d.phase === 'reply'
  ) {
    turns.at(-1).assistant.push({ type: 'text', text: d.value });
  }
}
const last = turns.pop();
const history = turns.flatMap((t) => [
  { role: 'user', text: t.user },
  ...(t.assistant.length ? [{ role: 'assistant', parts: t.assistant }] : []),
]);
console.log('history:', JSON.stringify(history, null, 1).slice(0, 1500));
console.log('message:', last.user);
const fork = await fetch(`${base}/eve/v1/regen/${sid}/fork`, {
  method: 'POST',
  headers: { authorization: auth, 'content-type': 'application/json' },
  body: JSON.stringify({ history, message: last.user, address }),
});
console.log('fork:', fork.status, await fork.text());
```

## Run (commands and outputs)

Baseline session S1 = `wrun_01M9ZD9CD258DC63M56KSZPPPN`.

```sh
C="curl -s -u probe:probe-secret -H content-type:application/json"
$C -X POST 127.0.0.1:4111/eve/v1/session -d '{"message":"write:alpha"}'                 # turn_0 -> write_note, once() approval opens
$C -X POST 127.0.0.1:4112/eve/v1/session/$S1 -d '{"answers":[{"interactionId":"IYw0kJTOFrqjGiCz","optionId":"approve"}]}'
$C -X POST 127.0.0.1:4112/eve/v1/session/$S1 -d '{"message":"inspect"}'                  # turn_1 -> inspect tool, the reply to regenerate
```

S1 facts (trimmed):

```
call.settled write_note {"wrote":"alpha"}             content.completed run_1 "reply #1 ... saw: user{text:write:alpha} | assistant{tool-call:write_note} | tool{tool-result:write_note}"
call.settled inspect {"state":{"writes":1,"last":"alpha"},"notes":"alpha"}   content.completed run_3 (turn_1 reply)
```

### A. Fork (probed)

```sh
node scripts/regen-fork.mjs 4112 $S1 "regen:$S1:1"
# history: [{role:user,text:"write:alpha"},{role:assistant,parts:[{type:tool,name:write_note,input:{text:alpha},output:{...}},{type:text,text:"reply #1 ..."}]}]  message: inspect
# fork: 200 {"ok":true,"from":"wrun_01M9ZD9CD258DC63M56KSZPPPN","delivery":{"sessionId":"wrun_01M9ZDARWX27J4ECK0VZS9NRGF",...}}
```

New session facts:

```
delivery.consumed {"history":[...the two entries...],"parts":[{"kind":"text","text":"inspect"}],"turnId":"turn_0"}
call.settled inspect {"session":"wrun_01M9ZDARWX27J4ECK0VZS9NRGF","state":{"writes":0,"last":""},"notes":"NO_FILE"}
content.completed "... saw: user{text:write:alpha} | assistant{tool-call:write_note} | tool{tool-result:write_note} | assistant{text:reply #1 ...} | user{text:inspect} | assistant{tool-call:inspect} | tool{tool-result:inspect}"
```

- Tool parts kept: the model saw `assistant{tool-call:write_note} | tool{tool-result:write_note}` from the seeded history.
- Session id changed; `defineState` reset (`writes:0`); sandbox new (`NO_FILE`).
- `write:beta` in the fork -> `interaction.opened ... "Approve Write note?"` (remembered `once()` lost). Same on a second fork (`wrun_01M9ZDDRRTFJPAC1HCPVHA6BWH`) that regenerated `write:beta`.
- Membership trap: the first fork passed `auth: { principalId:"probe", principalType:"user" }` and the eve channel answered `404 Session not found.` to the same basic-auth caller. With the full `SessionAuthContext` the httpBasic strategy builds (`{ attributes:{}, authenticator:"http-basic", principalId:"probe", principalType:"user" }`), fork 2's stream returns `200`. Our layer must pass the caller's real auth context through.
- `history` is a full rewrite of text+tool parts only; reasoning is refused (`InvalidSessionHistoryError`, docs `channels/_parts/eve/cors-audience-customization.mdx`; not re-probed).

### B. In place (probed)

```sh
$C -X POST 127.0.0.1:4111/eve/v1/regen/$S1/inplace -d '{"message":"inspect"}'
# {"ok":true,"delivery":{"sessionId":"wrun_01M9ZD9CD258DC63M56KSZPPPN","deliveryId":"9c7d2212-..."}}
```

Server log (process B ran the step):

```
[regen-strategy] session=wrun_01M9ZD9CD258DC63M56KSZPPPN requested=false len=9 userIdx=[0,4,8] roles=user/user,assistant/-,tool/-,assistant/-,user/user,assistant/-,tool/-,assistant/-,user/user
[regen-strategy] dropped 4 messages, new len=5
```

Stream:

```
context.started {"changeId":"change_0","kind":"compaction","trigger":{"inputTokens":148},"turnId":"turn_2"}
context.settled {"changeId":"change_0","kind":"compaction","outcome":"completed"}
call.settled inspect {"session":"wrun_01M9ZD9CD258DC63M56KSZPPPN","state":{"writes":1,"last":"alpha"},"notes":"alpha"}
content.completed run_5 (what the model saw)
```

What the model saw per reply:

```
run_1 user{text:write:alpha} | assistant{tool-call:write_note} | tool{tool-result:write_note}
run_3 ... | assistant{text:reply #1} | user{text:inspect} | assistant{tool-call:inspect} | tool{tool-result:inspect}        (original turn_1)
run_5 ... | assistant{text:reply #1} | user{text:inspect} | assistant{tool-call:inspect} | tool{tool-result:inspect}        (regenerated turn_2: the old inspect exchange is gone, no duplicate)
```

Follow-up after restart + rebuild (`write:beta` on S1):

```
call.started {"callId":"call_1_...","clearedBy":{"policy":"approval"}}       # remembered once() approval, no prompt
content.completed run_7 "... saw: user{write:alpha} | a{tool-call:write_note} | tool | a{reply #1} | user{inspect} | a{tool-call:inspect} | tool | a{reply #3 pid 3654520} | user{write:beta} | ..."
```

The trimmed history persisted: later turns see one inspect exchange, the regenerated one (reply from pid 3654520 = B's worker).

How B works: the strategy runs before every model call with `ctx.session.id`; when a mark row exists it `DELETE ... RETURNING`s it and returns `[...history.slice(0, prevUser), ...history.slice(latestUser)]` (drops the previous `kind:"user"` message, its tool calls/results and reply, keeps the just-delivered copy). Otherwise it returns `below()` (eve's default compaction), so normal compaction is untouched. eve's checks pass because calls and results are dropped together.

B's costs and open edges:

- `experimental.compaction` is experimental ("can change in any release").
- The stored stream is append-only: it still holds the superseded turn_1 and shows a duplicate user message plus a `context.* kind:"compaction"` pair. Our history loader/UI must hide the superseded turn (we know which: the mark records it). eve's `ctx.view`/`useEveAgent` will show both turns.
- The mark is consumed by the next model call in that session: our layer must cancel/await a running turn before marking (not probed: a mark set while another turn runs would trim that turn).
- Not probed: regenerating a reply whose turn is paused on an open approval (a tool call without result; eve's check "drops a tool call's result or a call" may refuse or the open interaction may linger); `eve dev`'s "strategy changed what it returned" check (prod `eve start` only here; our strategy is idempotent after the mark is gone).
- Alternative not probed: mark + `session.compact()` (strategy drops last user + reply on `ctx.requested`), then send. Same end state, two steps and a race on compaction settle.

## Cleanup

- Stopped my eve process groups 3722938 (A :4111) and 3722941 (B :4112); ports free. (The first pair, 3654401/3654404, stopped before the rebuild.)
- `DROP DATABASE probe_regen WITH (FORCE)`; container `eve-probe-pg` left running.
- Removed my two exited sandbox containers by ID: 8df718690422 (fork session wrun_01M9ZDARWX27J4ECK0VZS9NRGF) and b02797a9468e (S1 wrun_01M9ZD9CD258DC63M56KSZPPPN). Fork 2 never opened a sandbox.
- Deleted the copy `scratchpad/eve-probe-regen`; all its authored code is in this file. Base `eve-probe` untouched.
