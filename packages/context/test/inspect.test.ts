import assert from 'node:assert';
import { describe, it } from 'node:test';
import { z } from 'zod';

import {
  ContextEngine,
  InMemoryContextStore,
  XmlRenderer,
  assistantText,
  hint,
  isRecord,
  reminder,
  role,
  user,
} from '@deepagents/context';

import { buildSandbox } from '../src/testing/build-sandbox.fixture.ts';

/** A persisted user UIMessage carrying the reminder metadata its save folded in. */
const persistedUserMessageSchema = z.object({
  parts: z.array(
    z.looseObject({ type: z.string(), text: z.string().optional() }),
  ),
  metadata: z.looseObject({
    reminders: z.array(z.looseObject({ text: z.string(), mode: z.string() })),
  }),
});

/** The InspectResult fields the JSON round-trip test reads back. */
const inspectResultJsonSchema = z.object({
  rendered: z.string(),
  meta: z.looseObject({ chatId: z.string() }),
});

describe('ContextEngine.inspect()', () => {
  it('should return all expected fields with empty context', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-1',
    });

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    // Verify structure
    assert.strictEqual(
      typeof result.rendered,
      'string',
      'should have rendered',
    );
    assert.ok(isRecord(result.fragments), 'should have fragments');
    assert.ok(isRecord(result.graph), 'should have graph');
    assert.ok(isRecord(result.meta), 'should have meta');

    // Verify meta
    assert.strictEqual(result.meta.chatId, 'test-chat-1');
    assert.strictEqual(result.meta.branch, 'main');
    assert.strictEqual(typeof result.meta.timestamp, 'number');

    // Verify empty fragments
    assert.deepStrictEqual(result.fragments.context, []);
    assert.deepStrictEqual(result.fragments.pending, []);
    assert.deepStrictEqual(result.fragments.persisted, []);
  });

  it('should include context fragments in output', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-2',
    });

    engine.set(role('You are a helpful assistant.'));
    engine.set(hint('Be concise.'));

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    // Verify context fragments
    assert.strictEqual(result.fragments.context.length, 2);
    assert.strictEqual(result.fragments.context[0].name, 'role');
    assert.strictEqual(
      result.fragments.context[0].data,
      'You are a helpful assistant.',
    );
    assert.strictEqual(result.fragments.context[1].name, 'hint');

    // Verify rendered output contains the role (using XmlRenderer)
    assert.ok(result.rendered.includes('<role>'));
    assert.ok(result.rendered.includes('helpful assistant'));
  });

  it('should include pending messages', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-3',
    });

    engine.set(user('Hello!'));
    engine.set(assistantText('Hi there!'));

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    // Pending messages (not yet saved)
    assert.strictEqual(result.fragments.pending.length, 2);
    assert.strictEqual(result.fragments.pending[0].name, 'user');
    assert.strictEqual(result.fragments.pending[1].name, 'assistant');

    // No persisted messages yet
    assert.strictEqual(result.fragments.persisted.length, 0);
  });

  it('should include persisted messages after save', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-4',
    });

    engine.set(user('Hello!'));
    engine.set(assistantText('Hi there!'));
    await engine.save();

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    // After save, pending should be empty
    assert.strictEqual(result.fragments.pending.length, 0);

    // Persisted messages should exist
    assert.strictEqual(result.fragments.persisted.length, 2);
    assert.strictEqual(result.fragments.persisted[0].name, 'user');
    assert.strictEqual(result.fragments.persisted[1].name, 'assistant');
  });

  it('should keep reminder text visible in inspect persisted data and graph preview', async () => {
    const partMode = true;
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-reminders',
    });

    engine.set(
      reminder('tooltip-reminder', { asPart: partMode }),
      user({
        parts: [{ type: 'text', text: 'payload' }],
        id: 'user-reminder-msg',
        role: 'user',
      }),
    );
    await engine.save();

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    const persistedUser = result.fragments.persisted.find(
      (msg) => msg.id === 'user-reminder-msg',
    );
    assert.ok(persistedUser, 'should include persisted user message');

    const persistedData = persistedUserMessageSchema.parse(persistedUser.data);
    assert.strictEqual(persistedData.parts.at(0)?.text, 'payload');
    assert.strictEqual(
      persistedData.parts.at(1)?.text,
      '<system-reminder>tooltip-reminder</system-reminder>',
    );
    assert.strictEqual(
      persistedData.metadata.reminders.at(0)?.text,
      'tooltip-reminder',
    );
    assert.strictEqual(persistedData.metadata.reminders.at(0)?.mode, 'part');

    const graphUserNode = result.graph.nodes.find(
      (node) => node.id === 'user-reminder-msg',
    );
    assert.ok(graphUserNode, 'should include user node in graph');
    assert.ok(
      graphUserNode.content.includes('tooltip-reminder'),
      'graph preview should expose reminder text',
    );
  });

  it('should include graph data', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-6',
    });

    engine.set(user('Hello!'));
    engine.set(assistantText('Hi!'));
    await engine.save();

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    // Verify graph structure
    assert.strictEqual(result.graph.chatId, 'test-chat-6');
    assert.strictEqual(result.graph.nodes.length, 2);
    assert.ok(result.graph.branches.length >= 1);

    // Verify branch points to head
    const activeBranch = result.graph.branches.find((b) => b.isActive);
    assert.ok(activeBranch, 'should have active branch');
    assert.notStrictEqual(
      activeBranch.headMessageId ?? '',
      '',
      'active branch should have head',
    );
  });

  it('should be JSON-serializable', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      userId: 'test-user',
      store,
      chatId: 'test-chat-9',
    });

    engine.set(role('You are helpful.'));
    engine.set(user('Hello'));
    await engine.save();

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    // Should not throw
    const json = JSON.stringify(result);
    const parsed = inspectResultJsonSchema.parse(JSON.parse(json));

    // Verify round-trip
    assert.strictEqual(parsed.meta.chatId, 'test-chat-9');
    assert.ok(parsed.rendered.includes('helpful'));
  });
});
