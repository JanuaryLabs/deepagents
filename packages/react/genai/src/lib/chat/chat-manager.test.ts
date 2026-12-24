import { type UseChatHelpers, useChat } from '@ai-sdk/react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { StreamHarness, type StreamSource } from '@zukhruf/testing/streams';
import type { ChatStatus, ChatTransport, UIMessage, UIMessageChunk } from 'ai';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { admissionTransport } from './admission-transport.ts';
import {
  ChatManager,
  type ChatManagerOptions,
  type ChatSubmission,
  persistedPromptOf,
} from './chat-manager.ts';
import { useAgentChatSetup } from './chat.tsx';
import { writePrefill } from './prefill.ts';

type TestChatHelpers = UseChatHelpers<UIMessage>;

const PREFILL_STORAGE_KEY = 'pending-chat-prefill';
const streamHarness = new StreamHarness();

/**
 * The ONLY stubbed seam: the network transport. Every `sendMessages` returns a
 * stream the test holds open, so the test decides exactly when the real `Chat`
 * leaves the busy state. Everything above this boundary — `Chat`, `useChat`,
 * `ChatManager` — runs for real.
 */
class ControllableTransport implements ChatTransport<UIMessage> {
  readonly streams: StreamSource<UIMessageChunk>[] = [];
  sendCount = 0;
  reconnectCount = 0;

  sendMessages: ChatTransport<UIMessage>['sendMessages'] = (options) => {
    this.sendCount++;
    const handle = streamHarness.source<UIMessageChunk>();
    this.streams.push(handle);
    options.abortSignal?.addEventListener(
      'abort',
      () => handle[Symbol.dispose](),
      { once: true },
    );
    return Promise.resolve(handle.stream);
  };

  reconnectToStream: ChatTransport<UIMessage>['reconnectToStream'] = () => {
    this.reconnectCount++;
    return Promise.resolve(null);
  };

  get latest(): StreamSource<UIMessageChunk> | undefined {
    return this.streams[this.streams.length - 1];
  }

  /** Push a text chunk so the latest open stream advances 'submitted' → 'streaming'. */
  beginStreaming(id = 'text-0'): void {
    if (this.latest?.state === 'open') {
      this.latest.enqueue({ type: 'text-start', id });
    }
  }

  closeOldestOpen(): void {
    this.streams.find((s) => s.state === 'open')?.close();
  }

  closeAll(): void {
    for (const handle of [...this.streams]) handle[Symbol.dispose]();
  }
}

/**
 * Adds the upload capability. Uploads resolve immediately unless the test asks
 * to hold them, in which case it settles each one by hand.
 */
class UploadingTransport extends ControllableTransport {
  readonly uploads: Array<{ sessionId: string; file: File }> = [];
  private readonly holdUploads: boolean;
  private readonly settlers: Array<{
    resolve(receipt: ReturnType<typeof uploadReceipt>): void;
    reject(error: Error): void;
  }> = [];

  constructor(options: { holdUploads?: boolean } = {}) {
    super();
    this.holdUploads = options.holdUploads ?? false;
  }

  uploadFile = (sessionId: string, file: File) => {
    this.uploads.push({ sessionId, file });
    return new Promise<ReturnType<typeof uploadReceipt>>((resolve, reject) => {
      if (this.holdUploads) {
        this.settlers.push({ resolve, reject });
        return;
      }
      resolve(uploadReceipt(sessionId, file));
    });
  };

  completeUpload(index: number): void {
    const { sessionId, file } = this.uploads[index];
    this.settlers[index].resolve(uploadReceipt(sessionId, file));
  }

  failUpload(index: number, error: Error): void {
    this.settlers[index].reject(error);
  }
}

function uploadReceipt(sessionId: string, file: File) {
  return {
    path: `/workspace/.uploads/${sessionId}/${file.name}`,
    name: file.name,
    mediaType: 'image/png' as const,
    size: file.size,
    url: `https://uploads.test/${sessionId}/${file.name}`,
  };
}

function withStubUploads(
  options: Omit<
    ChatManagerOptions,
    | 'chat'
    | 'uploadFile'
    | 'cancel'
    | 'onQueueInterrupted'
    | 'onRunningWork'
    | 'onTurnRefused'
  >,
): Omit<
  ChatManagerOptions,
  'chat' | 'cancel' | 'onQueueInterrupted' | 'onRunningWork' | 'onTurnRefused'
> {
  return {
    ...options,
    uploadFile: async (sessionId, file) => uploadReceipt(sessionId, file),
  };
}

function imageFile(name = 'shot.png'): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: 'image/png',
  });
}

/**
 * Builds the chat as AgentProvider does, with useAgentChatSetup, and binds a
 * ChatManager to it on every render.
 */
function renderChatManager(
  managerOptions: Omit<
    ChatManagerOptions,
    'chat' | 'cancel' | 'onQueueInterrupted' | 'onRunningWork' | 'onTurnRefused'
  >,
  options: {
    transport: ChatTransport<UIMessage>;
    chatId?: string;
    initialMessages?: UIMessage[];
  },
) {
  const chatId = options.chatId ?? crypto.randomUUID();
  const managers: ChatManager[] = [];
  const transport = admissionTransport(options.transport, (admission) =>
    managers[0].admit(admission),
  );
  const rendered = renderHook(() => {
    const helpers = useAgentChatSetup({
      chatId,
      initialMessages: options.initialMessages,
      transport,
      onFinish: (event) => managers[0].finished(event),
    });
    const [manager] = useState(() => {
      const created = new ChatManager({
        ...managerOptions,
        cancel: async () => {},
        onQueueInterrupted: () => {},
        onRunningWork: () => {},
        onTurnRefused: () => {},
        chat: helpers,
      });
      managers.push(created);
      return created;
    });
    manager.bind(helpers);
    return { helpers, manager };
  });
  return {
    manager: rendered.result.current.manager,
    result: {
      get current() {
        return rendered.result.current.helpers;
      },
    },
    unmount: rendered.unmount,
  };
}

function isBusy(status: ChatStatus): boolean {
  return status === 'streaming' || status === 'submitted';
}

function textOf(message: UIMessage): string | undefined {
  const part = message.parts.find((p) => p.type === 'text');
  return part?.text;
}

function userTexts(messages: readonly UIMessage[]): string[] {
  return messages.filter((m) => m.role === 'user').map((m) => textOf(m) ?? '');
}

function plainSubmission(prompt: string): ChatSubmission {
  return { prompt, persistedPrompt: prompt };
}

function queuedPrompts(result: { current: TestChatHelpers }): string[] {
  return result.current.experimental_queuedMessages.map((message) =>
    persistedPromptOf(message),
  );
}

/**
 * Drive the chat into a busy state through its real public surface by sending a
 * primer message whose response stream stays open.
 */
async function makeBusy(
  manager: ChatManager,
  result: { current: TestChatHelpers },
): Promise<void> {
  await act(async () => {
    await manager.submit(plainSubmission('primer'));
  });
  await waitFor(() => {
    expect(isBusy(result.current.status)).toBe(true);
  });
}

describe('ChatManager', () => {
  describe('submission', () => {
    it('submitted message appears in chat', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await act(async () => {
          await manager.submit(plainSubmission('hello'));
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        const [message] = result.current.messages;
        expect(message.role).toBe('user');
        expect(textOf(message)).toBe('hello');
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('submitted message includes metadata', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await act(async () => {
          await manager.submit({
            ...plainSubmission('hello'),
            metadata: { alias: 'test-skill' },
          });
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(result.current.messages[0].metadata).toEqual({
          alias: 'test-skill',
          persistedPrompt: 'hello',
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('marks conversation as started after first submit', async () => {
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        expect(manager.hasSubmitted).toBe(false);
        await act(async () => {
          await manager.submit(plainSubmission('hello'));
        });
        expect(manager.hasSubmitted).toBe(true);
      } finally {
        unmount();
        transport.closeAll();
      }
    });
  });

  describe('queue', () => {
    it('queues message when chat is busy', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await makeBusy(manager, result);
        const before = result.current.messages.length;

        await act(async () => {
          await manager.submit(plainSubmission('queued'));
        });

        expect(result.current.messages.length).toBe(before);
        expect(queuedPrompts(result)).toEqual(['queued']);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('queues the second of two submits made in the same tick', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await act(async () => {
          void manager.submit(plainSubmission('first'));
          void manager.submit(plainSubmission('second'));
        });

        expect(transport.sendCount).toBe(1);
        expect(queuedPrompts(result)).toEqual(['second']);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('sends queued messages in order, one per finished response', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await makeBusy(manager, result);

        await act(async () => {
          await manager.submit(plainSubmission('first'));
          await manager.submit(plainSubmission('second'));
        });
        expect(queuedPrompts(result)).toEqual(['first', 'second']);

        await act(async () => {
          transport.closeOldestOpen();
        });

        await waitFor(() => {
          expect(userTexts(result.current.messages)).toEqual([
            'primer',
            'first',
          ]);
        });
        expect(queuedPrompts(result)).toEqual(['second']);

        await act(async () => {
          transport.closeOldestOpen();
        });
        await waitFor(() => {
          expect(userTexts(result.current.messages)).toEqual([
            'primer',
            'first',
            'second',
          ]);
        });
        expect(queuedPrompts(result)).toEqual([]);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('does not drain when status stays busy', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await makeBusy(manager, result);

        await act(async () => {
          await manager.submit(plainSubmission('queued'));
        });
        expect(queuedPrompts(result)).toEqual(['queued']);

        await act(async () => {
          transport.beginStreaming();
        });
        await waitFor(() => {
          expect(result.current.status).toBe('streaming');
        });

        expect(queuedPrompts(result)).toEqual(['queued']);
        expect(userTexts(result.current.messages)).toEqual(['primer']);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('queues the prompt as typed but sends the already-resolved prompt', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await makeBusy(manager, result);

        await act(async () => {
          await manager.submit({
            prompt: 'List the latest conversations.\n\nfrom today',
            persistedPrompt: '/prompts:recent from today',
          });
        });

        expect(queuedPrompts(result)).toEqual(['/prompts:recent from today']);

        await act(async () => {
          transport.closeOldestOpen();
        });
        await waitFor(() => {
          expect(userTexts(result.current.messages)).toContain(
            'List the latest conversations.\n\nfrom today',
          );
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });
  });

  describe('files', () => {
    it('uploads files and sends a text-only message carrying the receipts in metadata', async () => {
      const transport = new UploadingTransport();
      const { manager, result, unmount } = renderChatManager(
        {
          uploadFile: transport.uploadFile,
          onResetChat: () => {},
        },
        {
          transport,
          chatId: 'chat-files',
        },
      );
      try {
        const file = imageFile();
        await act(async () => {
          await manager.submit({
            ...plainSubmission('describe [Image #1]'),
            metadata: { source: 'composer' },
            files: [file],
          });
        });

        expect(transport.uploads).toHaveLength(1);
        expect(transport.uploads[0].sessionId).toBe('chat-files');
        expect(transport.uploads[0].file).toBe(file);
        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(result.current.messages[0].parts).toEqual([
          { type: 'text', text: 'describe [Image #1]' },
        ]);
        expect(result.current.messages[0].metadata).toEqual({
          source: 'composer',
          persistedPrompt: 'describe [Image #1]',
          uploads: [
            {
              path: '/workspace/.uploads/chat-files/shot.png',
              name: 'shot.png',
              mediaType: 'image/png',
              size: 4,
              url: 'https://uploads.test/chat-files/shot.png',
            },
          ],
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('queued submissions carry the receipts and send them when the chat is ready', async () => {
      const transport = new UploadingTransport();
      const { manager, result, unmount } = renderChatManager(
        {
          uploadFile: transport.uploadFile,
          onResetChat: () => {},
        },
        {
          transport,
          chatId: 'chat-queue',
        },
      );
      const receipt = {
        path: '/workspace/.uploads/chat-queue/later.png',
        name: 'later.png',
        mediaType: 'image/png',
        size: 4,
        url: 'https://uploads.test/chat-queue/later.png',
      };
      try {
        await makeBusy(manager, result);

        await act(async () => {
          await manager.submit({
            ...plainSubmission('later [Image #1]'),
            files: [imageFile('later.png')],
          });
        });

        expect(userTexts(result.current.messages)).toEqual(['primer']);
        expect(
          result.current.experimental_queuedMessages.map(
            (message) => message.metadata,
          ),
        ).toEqual([
          { persistedPrompt: 'later [Image #1]', uploads: [receipt] },
        ]);

        await act(async () => {
          transport.closeOldestOpen();
        });
        await waitFor(() => {
          expect(userTexts(result.current.messages)).toEqual([
            'primer',
            'later [Image #1]',
          ]);
        });
        const sent = result.current.messages.filter(
          (m) => m.role === 'user',
        )[1];
        expect(sent.parts).toEqual([
          { type: 'text', text: 'later [Image #1]' },
        ]);
        expect(sent.metadata).toEqual({
          persistedPrompt: 'later [Image #1]',
          uploads: [receipt],
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('a text-only submit waits behind a submit that is still uploading', async () => {
      const transport = new UploadingTransport({ holdUploads: true });
      const { manager, result, unmount } = renderChatManager(
        {
          uploadFile: transport.uploadFile,
          onResetChat: () => {},
        },
        {
          transport,
          chatId: 'chat-order',
        },
      );
      try {
        let withImage!: Promise<void>;
        let after!: Promise<void>;
        await act(async () => {
          withImage = manager.submit({
            ...plainSubmission('with image'),
            files: [imageFile()],
          });
          after = manager.submit(plainSubmission('after'));
        });
        await waitFor(() => {
          expect(transport.uploads).toHaveLength(1);
        });
        expect(transport.sendCount).toBe(0);
        expect(queuedPrompts(result)).toEqual([]);

        await act(async () => {
          transport.completeUpload(0);
          await Promise.all([withImage, after]);
        });

        await waitFor(() => {
          expect(userTexts(result.current.messages)).toEqual(['with image']);
        });
        expect(queuedPrompts(result)).toEqual(['after']);

        await act(async () => {
          transport.closeOldestOpen();
        });
        await waitFor(() => {
          expect(userTexts(result.current.messages)).toEqual([
            'with image',
            'after',
          ]);
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('rejects an upload completion after the manager binds a different chat', async () => {
      const uploading = new UploadingTransport({ holdUploads: true });
      const replacement = new ControllableTransport();
      const first = renderChatManager(
        { uploadFile: uploading.uploadFile, onResetChat: () => {} },
        { transport: uploading, chatId: 'chat-a' },
      );
      const { manager } = first;
      const second = renderHook(() =>
        useChat({ id: 'chat-b', transport: replacement }),
      );
      try {
        let pending!: Promise<void>;
        await act(async () => {
          pending = manager.submit({
            ...plainSubmission('describe [Image #1]'),
            files: [imageFile()],
          });
        });
        await waitFor(() => {
          expect(uploading.uploads).toHaveLength(1);
        });

        manager.bind(second.result.current);
        const rejection = expect(pending).rejects.toThrow(
          'The chat changed before the submission was sent.',
        );
        await act(async () => {
          uploading.completeUpload(0);
          await rejection;
        });

        expect(second.result.current.messages).toEqual([]);
        expect(replacement.sendCount).toBe(0);
      } finally {
        first.unmount();
        second.unmount();
        uploading.closeAll();
        replacement.closeAll();
      }
    });

    it('a failed upload rejects the submit and sends nothing', async () => {
      const transport = new UploadingTransport({ holdUploads: true });
      const { manager, result, unmount } = renderChatManager(
        {
          uploadFile: transport.uploadFile,
          onResetChat: () => {},
        },
        { transport },
      );
      try {
        let rejection!: Promise<void>;
        await act(async () => {
          rejection = expect(
            manager.submit({
              ...plainSubmission('broken [Image #1]'),
              files: [imageFile()],
            }),
          ).rejects.toThrow('disk full');
        });
        await waitFor(() => {
          expect(transport.uploads).toHaveLength(1);
        });
        await act(async () => {
          transport.failUpload(0, new Error('disk full'));
          await rejection;
        });

        expect(transport.sendCount).toBe(0);
        expect(queuedPrompts(result)).toEqual([]);
        expect(result.current.messages).toEqual([]);
        expect(manager.hasSubmitted).toBe(false);

        await act(async () => {
          await manager.submit(plainSubmission('still works'));
        });
        await waitFor(() => {
          expect(userTexts(result.current.messages)).toEqual(['still works']);
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });
  });

  describe('chat operations', () => {
    it('clearChat empties messages, resets hasSubmitted, and clears queue', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await makeBusy(manager, result);
        await act(async () => {
          await manager.submit(plainSubmission('queued'));
        });
        expect(queuedPrompts(result)).toEqual(['queued']);

        await act(async () => {
          manager.clearChat();
        });

        await waitFor(() => {
          expect(result.current.messages).toEqual([]);
        });
        expect(manager.hasSubmitted).toBe(false);
        expect(queuedPrompts(result)).toEqual([]);

        await act(async () => {
          transport.closeOldestOpen();
        });
        expect(transport.sendCount).toBe(1);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('setChat replaces messages and derives hasSubmitted', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        const messages: UIMessage[] = [{ id: 'u1', role: 'user', parts: [] }];
        await act(async () => {
          manager.setChat(messages);
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(result.current.messages[0].id).toBe('u1');
        expect(manager.hasSubmitted).toBe(true);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('setChat with empty array marks conversation as not started', async () => {
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        {
          transport,
          initialMessages: [
            { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] },
          ],
        },
      );
      try {
        await act(async () => {
          manager.setChat([]);
        });

        expect(manager.hasSubmitted).toBe(false);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('stop halts the chat', async () => {
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await makeBusy(manager, result);

        await act(async () => {
          await manager.stop();
        });

        await waitFor(() => {
          expect(result.current.status).toBe('ready');
        });
      } finally {
        unmount();
        transport.closeAll();
      }
    });
  });

  describe('reset and prefill', () => {
    it('resetChat generates a new chatId and notifies via callback', () => {
      let receivedChatId: string | undefined;
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({
          onResetChat: (id) => {
            receivedChatId = id;
          },
        }),
        { transport },
      );
      try {
        manager.resetChat();

        expect(receivedChatId).toBeTruthy();
        expect(typeof receivedChatId).toBe('string');
        expect((receivedChatId ?? '').length).toBeGreaterThan(0);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('resetChat with prompt stores prefill for the new chatId', () => {
      sessionStorage.clear();
      let receivedChatId: string | undefined;
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({
          onResetChat: (id) => {
            receivedChatId = id;
          },
        }),
        { transport },
      );
      try {
        manager.resetChat({
          prompt: 'my expanded prompt',
          persistedPrompt: 'my prompt',
        });

        const raw = sessionStorage.getItem(PREFILL_STORAGE_KEY);
        expect(raw).not.toBeNull();
        const prefill = z
          .object({
            prompt: z.string(),
            persistedPrompt: z.string(),
            targetChatId: z.string(),
          })
          .parse(JSON.parse(raw ?? ''));
        expect(prefill.prompt).toBe('my expanded prompt');
        expect(prefill.persistedPrompt).toBe('my prompt');
        expect(prefill.targetChatId).toBe(receivedChatId);
      } finally {
        unmount();
        transport.closeAll();
      }
    });

    it('consumePrefill submits stored prompt when chatId matches', async () => {
      sessionStorage.clear();
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        const chatId = 'target-123';
        writePrefill({
          prompt: 'prefilled',
          persistedPrompt: 'prefilled',
          targetChatId: chatId,
        });

        await act(async () => {
          manager.consumePrefill(chatId);
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(textOf(result.current.messages[0])).toBe('prefilled');
        expect(sessionStorage.getItem(PREFILL_STORAGE_KEY)).toBeNull();
      } finally {
        unmount();
        transport.closeAll();
        sessionStorage.clear();
      }
    });

    it('consumePrefill sends the host metadata beside the upload receipts', async () => {
      sessionStorage.clear();
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      const receipt = {
        path: '/workspace/.uploads/target-meta/scan.png',
        name: 'scan.png',
        mediaType: 'image/png' as const,
        size: 4,
        url: 'https://uploads.test/target-meta/scan.png',
      };
      try {
        writePrefill({
          prompt: 'look [Image #1]',
          persistedPrompt: 'look [Image #1]',
          targetChatId: 'target-meta',
          metadata: { a: 1 },
          uploads: [receipt],
        });

        await act(async () => {
          manager.consumePrefill('target-meta');
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(result.current.messages[0].metadata).toStrictEqual({
          a: 1,
          uploads: [receipt],
          persistedPrompt: 'look [Image #1]',
        });
      } finally {
        unmount();
        transport.closeAll();
        sessionStorage.clear();
      }
    });

    it('consumePrefill sends the host metadata alone when there are no uploads', async () => {
      sessionStorage.clear();
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        writePrefill({
          prompt: 'hello',
          persistedPrompt: 'hello',
          targetChatId: 'target-meta',
          metadata: { a: 1 },
        });

        await act(async () => {
          manager.consumePrefill('target-meta');
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(result.current.messages[0].metadata).toStrictEqual({
          a: 1,
          persistedPrompt: 'hello',
        });
      } finally {
        unmount();
        transport.closeAll();
        sessionStorage.clear();
      }
    });

    it('consumePrefill sends the upload receipts over a host uploads key', async () => {
      sessionStorage.clear();
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      const receipt = {
        path: '/workspace/.uploads/target-meta/scan.png',
        name: 'scan.png',
        mediaType: 'image/png' as const,
        size: 4,
        url: 'https://uploads.test/target-meta/scan.png',
      };
      try {
        writePrefill({
          prompt: 'look [Image #1]',
          persistedPrompt: 'look [Image #1]',
          targetChatId: 'target-meta',
          metadata: { uploads: 'host' },
          uploads: [receipt],
        });

        await act(async () => {
          manager.consumePrefill('target-meta');
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(result.current.messages[0].metadata).toStrictEqual({
          uploads: [receipt],
          persistedPrompt: 'look [Image #1]',
        });
      } finally {
        unmount();
        transport.closeAll();
        sessionStorage.clear();
      }
    });

    it('consumePrefill ignores stored prompt when chatId does not match', async () => {
      sessionStorage.clear();
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        writePrefill({
          prompt: 'prefilled',
          persistedPrompt: 'prefilled',
          targetChatId: 'other-id',
        });

        await act(async () => {
          manager.consumePrefill('my-id');
        });

        expect(result.current.messages).toHaveLength(0);
        expect(sessionStorage.getItem(PREFILL_STORAGE_KEY)).not.toBeNull();
      } finally {
        unmount();
        transport.closeAll();
        sessionStorage.clear();
      }
    });
  });

  describe('message utilities', () => {
    it('finds the user message that triggered a tool call', () => {
      const messages: UIMessage[] = [
        { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'help' }] },
        {
          id: 'a1',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'help',
              toolCallId: 'tc1',
              state: 'input-available',
              input: {},
            },
          ],
        },
      ];
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        {
          transport,
          initialMessages: messages,
        },
      );
      try {
        const result = manager.getTriggeringUserMessage('tc1');

        expect(result?.id).toBe('u1');
        expect(result?.role).toBe('user');
      } finally {
        unmount();
      }
    });

    it('returns null when no message matches the toolCallId', () => {
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        {
          transport,
          initialMessages: [{ id: 'u1', role: 'user', parts: [] }],
        },
      );
      try {
        expect(manager.getTriggeringUserMessage('nonexistent')).toBeNull();
      } finally {
        unmount();
      }
    });

    it('finds the last user message id', () => {
      const messages: UIMessage[] = [
        { id: 'u1', role: 'user', parts: [] },
        { id: 'a1', role: 'assistant', parts: [] },
        { id: 'u2', role: 'user', parts: [] },
        { id: 'a2', role: 'assistant', parts: [] },
      ];
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        {
          transport,
          initialMessages: messages,
        },
      );
      try {
        expect(manager.getLastUserMessageId()).toBe('u2');
      } finally {
        unmount();
      }
    });

    it('returns null when there are no user messages', () => {
      const transport = new ControllableTransport();
      const { manager, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        {
          transport,
          initialMessages: [{ id: 'a1', role: 'assistant', parts: [] }],
        },
      );
      try {
        expect(manager.getLastUserMessageId()).toBeNull();
      } finally {
        unmount();
      }
    });
  });

  describe('initialize', () => {
    it('consumes prefill matching the passed chatId', async () => {
      sessionStorage.clear();
      const chatId = 'target-abc';
      writePrefill({
        prompt: 'auto submit',
        persistedPrompt: 'auto submit',
        targetChatId: chatId,
      });
      const transport = new ControllableTransport();
      const { manager, result, unmount } = renderChatManager(
        withStubUploads({ onResetChat: () => {} }),
        { transport },
      );
      try {
        await act(async () => {
          manager.initialize(chatId);
        });

        await waitFor(() => {
          expect(result.current.messages).toHaveLength(1);
        });
        expect(textOf(result.current.messages[0])).toBe('auto submit');
      } finally {
        unmount();
        transport.closeAll();
        sessionStorage.clear();
      }
    });
  });
});
