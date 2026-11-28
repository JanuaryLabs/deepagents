import { cleanup, render, screen } from '@testing-library/react';
import type { ChatStatus, ChatTransport, ToolUIPart, UIMessage } from 'ai';
import { expect, test } from 'vitest';

import type { ChatDataTypes } from '@deepagents/context';
import {
  AgentProvider,
  CompactMessages,
  type ComponentRegistry,
  type UploadReceipt,
  useAgentMessages,
} from '@deepagents/react-genai';

type ChatMessage = UIMessage<unknown, ChatDataTypes>;

class IdleTransport implements ChatTransport<ChatMessage> {
  sendMessages: ChatTransport<ChatMessage>['sendMessages'] = () =>
    Promise.reject(new Error('No send expected'));

  reconnectToStream: ChatTransport<ChatMessage>['reconnectToStream'] = () =>
    Promise.resolve(null);

  uploadFile = async (sessionId: string, file: File) => ({
    path: `/workspace/.uploads/${sessionId}/${file.name}`,
    name: file.name,
    mediaType: 'image/png' as const,
    size: file.size,
    url: `https://uploads.test/${sessionId}/${file.name}`,
  });

  cancel = async () => {};
}

const uploadPath = '/workspace/.uploads/u/s/abc.jpg';

// The receipt the upload route answered, as ChatManager sends it on the
// user message's metadata.
const receipt = {
  path: uploadPath,
  name: 'scan.jpg',
  mediaType: 'image/jpeg',
  size: 2048,
  url: 'https://uploads.test/u/s/abc.jpg',
} satisfies UploadReceipt;

function AssistantSteps({ status }: { status: ChatStatus }) {
  const { messages } = useAgentMessages();
  const index = messages.findLastIndex((m) => m.role === 'assistant');
  const message = messages[index];
  return (
    <CompactMessages.Root messages={messages} status={status}>
      <CompactMessages.Item message={message} index={index}>
        <CompactMessages.AssistantContent />
      </CompactMessages.Item>
    </CompactMessages.Root>
  );
}

/**
 * A chat whose first turn attached the scan and whose latest turn asks
 * about it, so the receipt sits on an earlier user message than the read.
 */
function renderRead(
  part: ToolUIPart,
  options: { status?: ChatStatus; registry?: ComponentRegistry } = {},
) {
  const status = options.status ?? 'ready';
  render(
    <AgentProvider
      chatId="upload-read-label"
      initialMessages={[
        {
          id: 'user-1',
          role: 'user',
          parts: [{ type: 'text', text: 'Here is my scan' }],
          metadata: { uploads: [receipt] },
        },
        {
          id: 'assistant-1',
          role: 'assistant',
          parts: [{ type: 'text', text: 'Got it.' }],
        },
        {
          id: 'user-2',
          role: 'user',
          parts: [{ type: 'text', text: 'What does it show?' }],
        },
        { id: 'assistant-2', role: 'assistant', parts: [part] },
      ]}
      transport={new IdleTransport()}
      registry={options.registry}
      onResetChat={() => {}}
    >
      <AssistantSteps status={status} />
    </AgentProvider>,
  );
  return screen.getAllByRole('button')[0];
}

function readFile(state: ToolUIPart['state'], path = uploadPath): ToolUIPart {
  const input = { path };
  switch (state) {
    case 'input-streaming':
      return { type: 'tool-readFile', toolCallId: 'read-1', state, input };
    case 'input-available':
      return { type: 'tool-readFile', toolCallId: 'read-1', state, input };
    case 'output-available':
      return {
        type: 'tool-readFile',
        toolCallId: 'read-1',
        state,
        input,
        output: 'binary',
      };
    case 'output-error':
      return {
        type: 'tool-readFile',
        toolCallId: 'read-1',
        state,
        input,
        errorText: 'EACCES',
      };
    case 'output-denied':
      return {
        type: 'tool-readFile',
        toolCallId: 'read-1',
        state,
        input,
        approval: { id: 'approval-1', approved: false },
      };
    default:
      throw new Error(`No fixture for ${state}`);
  }
}

const cases: Array<{
  state: ToolUIPart['state'];
  status: ChatStatus;
  words: string;
}> = [
  { state: 'input-streaming', status: 'streaming', words: 'Reading scan.jpg' },
  { state: 'input-available', status: 'streaming', words: 'Reading scan.jpg' },
  { state: 'output-available', status: 'ready', words: 'Read scan.jpg' },
  { state: 'output-error', status: 'ready', words: 'Could not read scan.jpg' },
  { state: 'output-denied', status: 'ready', words: 'Could not read scan.jpg' },
];

test.each(cases)(
  'a read of an attached upload in $state names the file, not its sandbox path',
  ({ state, status, words }) => {
    try {
      const trigger = renderRead(readFile(state), { status });

      expect(trigger).toHaveTextContent(new RegExp(`^${words}$`));
      // The group's title and the step row inside it both say it.
      expect(screen.getAllByText(words)).toHaveLength(2);
      expect(document.body).not.toHaveTextContent('/workspace/.uploads');
    } finally {
      cleanup();
    }
  },
);

test('a tool of any name whose input holds an upload path names the file', () => {
  try {
    const trigger = renderRead({
      type: 'tool-inspectImage',
      toolCallId: 'inspect-1',
      state: 'output-available',
      input: { file: uploadPath, zoom: 2 },
      output: 'a fracture',
    });

    expect(trigger).toHaveTextContent(/^Read scan\.jpg$/);
    expect(document.body).not.toHaveTextContent('/workspace/.uploads');
  } finally {
    cleanup();
  }
});

test("a host label gets the read's upload receipt and its words win", () => {
  const seen: Array<UploadReceipt | undefined> = [];
  try {
    const trigger = renderRead(readFile('output-available'), {
      registry: {
        readFile: {
          static: true,
          component: () => null,
          label: (_part, upload) => {
            seen.push(upload);
            return { kind: 'sentence', text: `Looked at ${upload?.name}` };
          },
        },
      },
    });

    expect(trigger).toHaveTextContent(/^Looked at scan\.jpg$/);
    expect(screen.queryByText('Read scan.jpg')).not.toBeInTheDocument();
    expect(seen.at(-1)).toStrictEqual(receipt);
  } finally {
    cleanup();
  }
});

test('a host label of a call that reads no attachment gets no receipt', () => {
  const seen: Array<UploadReceipt | undefined> = [];
  try {
    renderRead(readFile('output-available', '/workspace/notes.txt'), {
      registry: {
        readFile: {
          static: true,
          component: () => null,
          label: (_part, upload) => {
            seen.push(upload);
            return { kind: 'sentence', text: 'Read the notes' };
          },
        },
      },
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((upload) => upload === undefined)).toBe(true);
  } finally {
    cleanup();
  }
});

test('a read of a path no upload holds still draws the call line', () => {
  try {
    const trigger = renderRead(
      readFile('output-available', '/workspace/.uploads/u/s/other.jpg'),
    );

    expect(trigger).toHaveTextContent(
      /^Called readFile\(path: \/workspace\/\.uploads\/u\/s\/oth/,
    );
    expect(screen.queryByText(/scan\.jpg/)).not.toBeInTheDocument();
  } finally {
    cleanup();
  }
});

const resultPath = '/workspace/results/r1.json';

/**
 * A host that labels only the reads of its own result files, as Meddit
 * labels readFile, and keeps the package's default for every other read.
 */
const resultFileRegistry: ComponentRegistry = {
  readFile: {
    static: true,
    component: () => null,
    label: (part) =>
      Object.values(part.input ?? {}).includes(resultPath)
        ? { kind: 'sentence', text: 'Opened the results' }
        : undefined,
  },
};

test.each(cases.slice(1, 3))(
  'a host label that returns undefined keeps the upload sentence in $state',
  ({ state, status, words }) => {
    try {
      const trigger = renderRead(readFile(state), {
        status,
        registry: resultFileRegistry,
      });

      expect(trigger).toHaveTextContent(new RegExp(`^${words}$`));
      expect(screen.getAllByText(words)).toHaveLength(2);
      expect(document.body).not.toHaveTextContent('/workspace/.uploads');
    } finally {
      cleanup();
    }
  },
);

test('the same host label names the calls it labels', () => {
  try {
    const trigger = renderRead(readFile('output-available', resultPath), {
      registry: resultFileRegistry,
    });

    expect(trigger).toHaveTextContent(/^Opened the results$/);
  } finally {
    cleanup();
  }
});

test('a host label that returns undefined for a read of no attachment keeps the call line', () => {
  try {
    const trigger = renderRead(
      readFile('output-available', '/workspace/notes.txt'),
      { registry: resultFileRegistry },
    );

    expect(trigger).toHaveTextContent(
      /^Called readFile\(path: \/workspace\/notes\.txt/,
    );
  } finally {
    cleanup();
  }
});
