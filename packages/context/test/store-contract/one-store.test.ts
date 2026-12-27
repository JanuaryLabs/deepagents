import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import { ChatNotFoundError } from '@deepagents/context';

import { storeCases } from './store-cases.ts';

const message = (index: number, chatId = 'chat-1') => ({
  id: `m-${index}`,
  chatId,
  parentId: index === 0 ? null : `m-${index - 1}`,
  name: 'user',
  data: String(index),
  createdAt: index,
});

void describe.each(storeCases, (storeCase) =>
  describe(storeCase.name, () => {
    describe('ContextStore on every engine', () => {
      it('gives back a chat of 12,000 messages whole and counts them in its branch', async () => {
        await using opened = await storeCase.open();
        const { store } = opened;
        await store.createChat({ id: 'chat-1', userId: 'user-1' });
        await store.addMessages(
          Array.from({ length: 12_000 }, (_, index) => message(index)),
        );
        const branch = await store.getActiveBranch('chat-1');
        await store.updateBranchHead(branch?.id ?? '', 'm-11999', null);

        const messages = await store.getMessages('chat-1');

        assert.deepEqual(
          {
            length: messages.length,
            first: messages.at(0)?.id,
            last: messages.at(-1)?.id,
            branches: (await store.listBranches('chat-1')).map(
              ({ name, messageCount }) => ({ name, messageCount }),
            ),
          },
          {
            length: 12_000,
            first: 'm-0',
            last: 'm-11999',
            branches: [{ name: 'main', messageCount: 12_000 }],
          },
        );
      });

      it('stores no message of a batch that names a missing chat, and names that chat', async () => {
        await using opened = await storeCase.open();
        const { store } = opened;
        await store.createChat({ id: 'chat-1', userId: 'user-1' });

        await assert.rejects(
          store.addMessages([message(0), message(1, 'no-such-chat')]),
          (error: unknown) =>
            error instanceof ChatNotFoundError &&
            error.chatId === 'no-such-chat',
        );

        assert.equal(await store.getMessage('m-0'), undefined);
      });

      it('finds a chat by a metadata key with a dot, and by a value of the same type alone', async () => {
        await using opened = await storeCase.open();
        const { store } = opened;
        for (const [id, metadata] of Object.entries({
          number: { pinned: 1 },
          boolean: { pinned: true },
          text: { pinned: 'true' },
          capital: { pinned: 'True' },
          dotted: { 'a.b': 'x' },
          nested: { a: { b: 'x' } },
          none: undefined,
        }))
          await store.createChat({ id, userId: 'user-1', metadata });
        const find = async (key: string, value: string | number | boolean) =>
          (await store.listChats({ metadata: { key, value } })).map(
            (chat) => chat.id,
          );

        assert.deepEqual(
          {
            number: await find('pinned', 1),
            boolean: await find('pinned', true),
            text: await find('pinned', 'true'),
            dotted: await find('a.b', 'x'),
          },
          {
            number: ['number'],
            boolean: ['boolean'],
            text: ['text'],
            dotted: ['dotted'],
          },
        );
      });

      it('previews the text of a message in the graph, not its JSON', async () => {
        await using opened = await storeCase.open();
        const { store } = opened;
        await store.createChat({ id: 'chat-1', userId: 'user-1' });
        await store.addMessages([
          {
            ...message(0),
            data: {
              id: 'm-0',
              role: 'user',
              parts: [{ type: 'text', text: 'which harbour' }],
            },
          },
        ]);

        const { nodes } = await store.getGraph('chat-1');

        assert.deepEqual(
          nodes.map((node) => node.content),
          ['which harbour'],
        );
      });

      it('writes nothing for a call whose signal has aborted', async () => {
        await using opened = await storeCase.open();
        const { store } = opened;
        const reason = new Error('the caller went away');

        await assert.rejects(
          store.createChat(
            { id: 'chat-1', userId: 'user-1' },
            { signal: AbortSignal.abort(reason) },
          ),
          reason,
        );

        assert.equal(await store.getChat('chat-1'), undefined);
      });
    });
  }),
);
