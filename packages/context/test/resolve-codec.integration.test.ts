import { type UIMessage } from 'ai';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  ContextEngine,
  InMemoryContextStore,
  type MessageFragment,
  XmlRenderer,
} from '@deepagents/context';

import { buildSandbox } from '../src/testing/build-sandbox.fixture.ts';

const AT = Date.UTC(2026, 0, 1);

function encodedMessage(
  text: string,
  options: { id: string; role?: UIMessage['role'] },
): UIMessage {
  return {
    id: options.id,
    role: options.role ?? 'assistant',
    parts: [{ type: 'text', text }],
  };
}

function codecBackedMessageFragment(message: UIMessage): MessageFragment {
  return {
    id: message.id,
    name: message.role,
    data: 'STALE_MESSAGE_DATA',
    type: 'message',
    persist: true,
    codec: {
      encode() {
        return message;
      },
      decode() {
        return message;
      },
    },
  };
}

describe('ContextEngine resolve/save with codec-backed messages', () => {
  it('resolve() uses codec.encode() for pending message fragments', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'codec-chat',
      userId: 'codec-user',
    });
    const message = encodedMessage('Fresh pending text', {
      id: 'pending-msg-1',
    });

    engine.set(codecBackedMessageFragment(message));

    const result = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    assert.deepStrictEqual(result.messages, [message]);
  });

  it('save() persists codec.encode() output for message fragments', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'codec-chat',
      userId: 'codec-user',
    });
    const message = encodedMessage('Fresh persisted text', {
      id: 'persisted-msg-1',
    });

    engine.set(codecBackedMessageFragment(message));
    await engine.save();

    const branch = await store.getActiveBranch('codec-chat');
    const headMessageId = branch?.headMessageId ?? '';
    assert.notStrictEqual(headMessageId, '');

    const chain = await store.getMessageChain(headMessageId);
    assert.strictEqual(chain.length, 1);
    assert.deepStrictEqual(chain[0].data, message);

    const resolved = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    assert.deepStrictEqual(resolved.messages, [message]);
  });

  it('resolve() rejects malformed persisted message data', async () => {
    const store = new InMemoryContextStore();
    const writer = new ContextEngine({
      store,
      chatId: 'codec-chat-invalid',
      userId: 'codec-user',
    });

    await writer.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    const branch = await store.getActiveBranch('codec-chat-invalid');
    assert.ok(branch);

    await store.addMessage({
      id: 'invalid-msg-1',
      chatId: 'codec-chat-invalid',
      parentId: null,
      name: 'user',
      type: 'message',
      data: { not: 'a-ui-message' },
      createdAt: AT,
    });
    await store.updateBranchHead(
      branch.id,
      'invalid-msg-1',
      branch.headMessageId,
    );

    const reader = new ContextEngine({
      store,
      chatId: 'codec-chat-invalid',
      userId: 'codec-user',
    });

    const sandbox = await buildSandbox();
    await assert.rejects(
      reader.resolve({ renderer: new XmlRenderer(), sandbox }),
      /Stored message "invalid-msg-1" is not a UIMessage/,
    );
  });
});
