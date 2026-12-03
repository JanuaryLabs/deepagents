import type { LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { PGlite } from '@electric-sql/pglite';
import { TemporaryFiles } from '@zukhruf/fs';
import type { SqliteDeclaration } from '@zukhruf/schema-drift/sqlite';
import { open } from '@zukhruf/sqlite-open';
import { waitFor } from '@zukhruf/testing/async';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { Hono } from 'hono';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { PgBoss, fromPglite } from 'pg-boss';
import { z } from 'zod';

import {
  SqliteContextStore,
  SqliteStreamStore,
  VirtualSandboxEnvironment,
} from '@deepagents/context';
import {
  AgentRuntime,
  type ChildProgress,
  type ConversationStatusChange,
  PgBossConversationStatusChangeSource,
  PgBossTurnQueue,
  SqliteMailboxStore,
  defineAgent,
  defineSandbox,
  defineStack,
  defineTool,
} from '@deepagents/experimental/zukhruf';
import {
  type HttpEnv,
  type OwnerEvent,
  http,
} from '@deepagents/experimental/zukhruf/http';

import { ControlledAgentStorage } from '../../testing/controlled-agent-storage.fixture.ts';
import { ownerEvents } from '../../testing/owner-events.fixture.ts';
import { streamsFor } from '../../testing/streams-for.fixture.ts';
import { usage } from '../../testing/usage.fixture.ts';
import { userTurn } from '../../testing/user-turn.fixture.ts';

/** A database in memory that stores `declaration`, applied as a host applies it before a store opens. */
function installed(declaration: SqliteDeclaration): DatabaseSync {
  const database = open(':memory:');
  declaration.apply(database, { rows: 'keep' });
  return database;
}

const childActivitySchema = z.looseObject({
  id: z.string(),
  type: z.enum(['spawn', 'message', 'followup', 'interrupt', 'completion']),
  at: z.number(),
  actorPath: z.string(),
  targetPath: z.string(),
  streamId: z.string(),
  outcome: z.enum(['completed', 'failed', 'cancelled']).optional(),
});

/** Child progress as the conversation status projector publishes it. */
const childProgressSchema = z.looseObject({
  chatId: z.string(),
  treeId: z.string(),
  path: z.string(),
  parentChatId: z.string(),
  declarationName: z.string(),
  state: z.enum([
    'pending',
    'queued',
    'running',
    'waitingOnApproval',
    'waitingOnUserInput',
    'completed',
    'failed',
    'interrupted',
  ]),
  activities: z.partialRecord(
    childActivitySchema.shape.type,
    childActivitySchema,
  ),
}) satisfies z.ZodType<ChildProgress>;

/** Owner events as the `/events` stream frames them; nothing is stripped. */
const ownerEventSchema = z.union([
  z.strictObject({ type: z.literal('ready') }),
  z.looseObject({
    type: z.literal('change'),
    resource: z.string(),
    id: z.string(),
    child: childProgressSchema.optional(),
  }),
]) satisfies z.ZodType<OwnerEvent>;

/** `/history` entries with the child progress each conversation reports. */
const historySchema = z.array(
  z.looseObject({
    chatId: z.string(),
    children: z.array(childProgressSchema).optional(),
  }),
);

const finish = {
  type: 'finish',
  finishReason: { unified: 'stop', raw: 'stop' },
  usage,
} satisfies LanguageModelV4StreamPart;
const text = (value: string): LanguageModelV4StreamPart[] => [
  { type: 'text-start', id: 'text' },
  { type: 'text-delta', id: 'text', delta: value },
  { type: 'text-end', id: 'text' },
  finish,
];
const response = (chunks: LanguageModelV4StreamPart[]) => ({
  stream: simulateReadableStream({
    chunks,
    initialDelayInMs: null,
    chunkDelayInMs: null,
  }),
});
const call = (
  toolName: string,
  input: unknown,
): LanguageModelV4StreamPart[] => [
  {
    type: 'tool-call',
    toolCallId: crypto.randomUUID(),
    toolName,
    input: JSON.stringify(input),
  },
  {
    type: 'finish',
    finishReason: { unified: 'tool-calls', raw: 'tool-calls' },
    usage,
  },
];

test(
  'child activity flows from worker operations through owner events and durable project snapshots',
  { timeout: 60_000 },
  async (t) => {
    const database = new PGlite();
    const boss = new PgBoss({ db: fromPglite(database), backend: 'pglite' });
    await using directory = await new TemporaryFiles().directory(
      'child-activity-',
    );
    const contextPath = join(directory.path, 'context.sqlite');
    using contextDb = open(contextPath);
    SqliteContextStore.declaration.apply(contextDb, { rows: 'keep' });
    SqliteContextStore.searchDeclaration.apply(contextDb, { rows: 'replace' });
    using observerDb = open(contextPath);
    const store = new SqliteContextStore(contextDb);
    const observerStore = new SqliteContextStore(observerDb);
    const streamStoreDatabase = installed(SqliteStreamStore.declaration);
    const streamStore = new SqliteStreamStore(streamStoreDatabase);
    const mailboxStoreDatabase = installed(SqliteMailboxStore.declaration);
    const mailboxStore = new SqliteMailboxStore(mailboxStoreDatabase);
    const streams = streamsFor(streamStore);
    const abort = new AbortController();
    const consumers: Promise<void>[] = [];
    const errors: unknown[] = [];
    boss.on('error', (error) => errors.push(error));
    try {
      await boss.start();
      const queue = await PgBossTurnQueue.create(boss, {
        pollingIntervalSeconds: 0.5,
        schema: 'pgboss',
      });
      const scripted: LanguageModelV4StreamPart[][] = [];
      const sandbox = defineSandbox(new VirtualSandboxEnvironment());
      const root = defineAgent({
        name: 'root',
        sandbox,
        instructions: [],
        model: new MockLanguageModelV4({
          doStream: async () => {
            return response(scripted.shift() ?? text('root done'));
          },
        }),
        subagents: [
          defineAgent({
            name: 'worker',
            sandbox,
            instructions: [],
            model: new MockLanguageModelV4({
              doStream: async () => response(text('child result')),
            }),
          }),
          defineAgent({
            name: 'blocked',
            sandbox,
            instructions: [],
            model: new MockLanguageModelV4({
              doStream: async ({ abortSignal }) => {
                await sleep(30_000, undefined, { signal: abortSignal });
                return response(text('should be interrupted'));
              },
            }),
          }),
          defineAgent({
            name: 'failed',
            sandbox,
            instructions: [],
            model: new MockLanguageModelV4({
              doStream: async () =>
                response([{ type: 'error', error: new Error('child failed') }]),
            }),
          }),
          defineAgent({
            name: 'approval',
            sandbox,
            instructions: [],
            toolApproval: { confirm: 'user-approval' },
            tools: {
              confirm: defineTool({
                description: 'Needs approval',
                inputSchema: z.object({}),
                execute: async () => 'approved',
              }),
            },
            model: new MockLanguageModelV4({
              doStream: async () => response(call('confirm', {})),
            }),
          }),
        ],
      });
      const options = { store, streams, queue, mailboxStore };
      const runtimeSetup = new AgentRuntime(root);
      const stack = defineStack(async () => ({
        storage: new ControlledAgentStorage(options),
        clock: globalThis,
        conversationStatusChanges: new PgBossConversationStatusChangeSource(
          boss,
        ),
      }));
      const runtime = await runtimeSetup.initialize(stack);
      // This host never executes a turn: every push must cross the database notification seam.
      const observerSetup = new AgentRuntime(root);
      const observerStack = defineStack(async () => ({
        storage: new ControlledAgentStorage({
          ...options,
          store: observerStore,
        }),
        clock: globalThis,
        conversationStatusChanges: new PgBossConversationStatusChangeSource(
          boss,
        ),
      }));
      const observer = await observerSetup.initialize(observerStack);
      const local: ConversationStatusChange[] = [];
      const subscription = await runtime.subscribeConversationStatus(
        abort.signal,
      );
      consumers.push(
        (async () => {
          try {
            for await (const event of subscription)
              if (event.type === 'change') local.push(event);
          } catch (error) {
            if (!abort.signal.aborted) throw error;
          }
        })(),
      );
      const app = new Hono<HttpEnv>();
      app.use('*', async (context, next) => {
        context.set('userId', context.req.header('x-user') ?? '');
        await next();
      });
      app.route('/runtime', http(observer));
      const listen = async (userId: string) => {
        const events: z.output<typeof ownerEventSchema>[] = [];
        const result = await app.request('/runtime/events', {
          headers: { 'x-user': userId },
          signal: abort.signal,
        });
        assert.equal(result.status, 200);
        const consumer = (async () => {
          for await (const event of ownerEvents(result))
            events.push(ownerEventSchema.parse(event));
        })();
        consumers.push(consumer);
        await waitFor(() => assert.deepEqual(events[0], { type: 'ready' }), {
          signal: t.signal,
        });
        return events;
      };
      const ownerReceived = await listen('owner');
      const otherEvents = await listen('other');
      await using worker = await runtime.work({ concurrency: 4 });
      void worker;
      const project = { userId: 'owner', chatId: crypto.randomUUID() };
      const secondProject = { userId: 'owner', chatId: crypto.randomUUID() };
      const otherProject = { userId: 'other', chatId: crypto.randomUUID() };
      const run = async (
        toolName: string,
        input: unknown,
        conversation = project,
      ) => {
        scripted.push(call(toolName, input), text('root done'));
        const turn = await runtime.enqueue(
          conversation,
          userTurn(crypto.randomUUID(), 'run operation'),
        );
        for await (const chunk of turn.stream) {
          assert.ok(chunk.type);
        }
        await waitFor(
          async () =>
            assert.equal(await queue.getTurnActivity(conversation), 'idle'),
          { signal: t.signal },
        );
        scripted.length = 0;
      };
      const spawn = (
        task_name: string,
        agent_type = 'worker',
        conversation = project,
      ) =>
        run(
          'spawn_agent',
          {
            task_name,
            agent_type,
            message: 'private task content',
            fork_turns: 'none',
          },
          conversation,
        );
      const snapshot = async (conversation = project) => {
        const result = await app.request('/runtime/history', {
          headers: { 'x-user': conversation.userId },
        });
        const history = historySchema.parse(await result.json());
        return (
          history.find((item) => item.chatId === conversation.chatId)
            ?.children ?? []
        );
      };
      const child = async (path: string) => {
        const found = (await snapshot()).find((entry) => entry.path === path);
        assert.ok(found, `child ${path} is in the project snapshot`);
        return found;
      };
      const state = async (path: string, expected: ChildProgress['state']) =>
        waitFor(
          async () => assert.equal((await child(path))?.state, expected),
          { signal: t.signal },
        );

      await spawn('research');
      await state('/root/research', 'completed');
      const research = await child('/root/research');
      assert.equal(research.activities.spawn?.actorPath, '/root');
      assert.equal(research.activities.completion?.outcome, 'completed');
      const resultMail = await mailboxStore.drain(project);
      assert.deepEqual(
        resultMail.map((mail) => [mail.type, mail.content]),
        [['FINAL_ANSWER', 'child result']],
      );

      await run('send_message', {
        target: 'research',
        message: 'private message content',
      });
      assert.equal((await child('/root/research'))?.state, 'completed');
      const firstMessage = (await child('/root/research')).activities.message;
      assert.ok(firstMessage);
      await run('send_message', {
        target: 'research',
        message: 'new private message',
      });
      const secondMessage = (await child('/root/research')).activities.message;
      assert.ok(secondMessage);
      assert.notEqual(firstMessage.id, secondMessage.id);
      assert.deepEqual(
        (
          await mailboxStore.drain({ userId: 'owner', chatId: research.chatId })
        ).map((mail) => mail.type),
        ['MESSAGE', 'MESSAGE'],
      );
      assert.ok(research.activities.completion);
      const firstCompletion = research.activities.completion.id;
      await run('followup_task', {
        target: 'research',
        message: 'private followup content',
      });
      await state('/root/research', 'completed');
      const nextCompletion = (await child('/root/research')).activities
        .completion;
      assert.ok(nextCompletion);
      assert.notEqual(nextCompletion.id, firstCompletion);
      assert.equal(
        (await child('/root/research')).activities.followup?.targetPath,
        '/root/research',
      );

      await spawn('blocked', 'blocked');
      await state('/root/blocked', 'running');
      await run('interrupt_agent', { target: 'blocked' });
      await state('/root/blocked', 'interrupted');
      const interrupted = await child('/root/blocked');
      assert.equal(interrupted.activities.interrupt?.actorPath, '/root');
      assert.equal(interrupted.activities.completion?.outcome, 'cancelled');
      await run('interrupt_agent', { target: 'blocked' });
      assert.deepEqual(
        (await child('/root/blocked')).activities,
        interrupted.activities,
      );
      await run('interrupt_agent', { target: 'missing' });
      assert.equal((await snapshot()).length, 2);
      const beforeRejectedOperations = await snapshot();
      await run('spawn_agent', {
        agent_type: 'missing',
        task_name: 'invalid',
        message: 'rejected',
        fork_turns: 'none',
      });
      await run('send_message', { target: 'missing', message: 'rejected' });
      await run('followup_task', { target: '/root', message: 'rejected' });
      assert.deepEqual(await snapshot(), beforeRejectedOperations);

      await spawn('approval', 'approval');
      await state('/root/approval', 'waitingOnApproval');
      assert.equal(
        (await child('/root/approval')).activities.completion,
        undefined,
      );
      await spawn('failed', 'failed');
      await state('/root/failed', 'failed');
      assert.equal(
        (await child('/root/failed')).activities.completion?.outcome,
        'failed',
      );
      await spawn('research', 'worker', secondProject);
      await spawn('research', 'worker', otherProject);

      await waitFor(
        () => {
          const childEvents = ownerReceived.filter(
            (event) => event.type === 'change' && event.child,
          );
          for (const kind of [
            'spawn',
            'message',
            'followup',
            'interrupt',
            'completion',
          ] as const) {
            assert.ok(
              childEvents.some(
                (event) =>
                  event.type === 'change' && event.child?.activities[kind],
              ),
            );
          }
          assert.ok(
            childEvents.some(
              (event) =>
                event.type === 'change' && event.child?.state === 'interrupted',
            ),
          );
          assert.ok(
            otherEvents.some((event) => event.type === 'change' && event.child),
          );
        },
        { signal: t.signal },
      );
      assert.ok(local.some((event) => event.child?.state === 'queued'));
      assert.ok(local.some((event) => event.child?.state === 'running'));
      assert.ok(
        local.some(
          (event) => event.child?.activities.message?.id === firstMessage.id,
        ),
      );
      assert.ok(
        local.some(
          (event) => event.child?.activities.message?.id === secondMessage.id,
        ),
      );
      for (const event of ownerReceived)
        if (event.type === 'change' && event.child)
          assert.notEqual(event.child.treeId, otherProject.chatId);
      for (const event of otherEvents)
        if (event.type === 'change' && event.child)
          assert.equal(event.child.treeId, otherProject.chatId);
      assert.equal(JSON.stringify(ownerReceived).includes('private'), false);
      assert.equal((await snapshot()).length, 4);
      assert.equal((await snapshot(secondProject)).length, 1);
      assert.ok(
        (await snapshot()).every(
          (entry) =>
            entry.treeId === project.chatId &&
            Object.keys(entry.activities).length <= 5,
        ),
      );
      using freshDb = open(contextPath);
      const freshStore = new SqliteContextStore(freshDb);
      const freshRuntimeSetup = new AgentRuntime(root);
      const freshRuntimeStack = defineStack(async () => ({
        storage: new ControlledAgentStorage({
          ...options,
          store: freshStore,
        }),
        clock: globalThis,
      }));
      const freshRuntime =
        await freshRuntimeSetup.initialize(freshRuntimeStack);
      assert.deepEqual(
        (await freshRuntime.listHistory('owner')).find(
          (item) => item.chatId === project.chatId,
        )?.children,
        await snapshot(),
      );
      assert.deepEqual(errors, []);
    } finally {
      abort.abort();
      await Promise.all(consumers);
      await boss.stop({ graceful: false });
      await database.close();
      mailboxStoreDatabase.close();
      streamStoreDatabase.close();
    }
  },
);
