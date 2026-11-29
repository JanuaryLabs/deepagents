import { QueryClient } from '@tanstack/react-query';

import {
  type HistoryRecord,
  isHistoryRecord,
} from '@deepagents/devtool-history';
import {
  ZukhrufChatTransport,
  serializeToolsRegistry,
} from '@deepagents/react-genai';

import { INTERACTIVE_ELEMENTS } from './elements.tsx';
import { TOOL_REGISTRY } from './tools.tsx';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
});

export async function loadRuntime(signal: AbortSignal) {
  const infoPath = document.querySelector<HTMLMetaElement>(
    'meta[name="deepagents-zukhruf-info"]',
  )?.content;
  if (!infoPath) {
    throw new Error('DevTool host did not configure the Zukhruf protocol path');
  }
  let transport: ZukhrufChatTransport | undefined;
  try {
    const discovered = await queryClient.fetchQuery({
      queryKey: ['runtime', 'transport', infoPath],
      queryFn: () =>
        ZukhrufChatTransport.discover(infoPath, {
          signal,
          tools: serializeToolsRegistry(TOOL_REGISTRY),
          elements: INTERACTIVE_ELEMENTS,
        }),
      staleTime: Infinity,
    });
    transport = discovered;
    const history = await queryClient.fetchQuery({
      queryKey: ['runtime', 'history', discovered.capabilities.history.href],
      queryFn: async () =>
        parseHistory(await read(discovered.capabilities.history.href, signal)),
    });
    return { transport, history, historyError: false };
  } catch {
    return { transport, history: [], historyError: true };
  }
}

async function read(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.json();
}

function parseHistory(body: unknown): HistoryRecord[] {
  if (!Array.isArray(body) || !body.every(isHistoryRecord)) {
    throw new Error('History response is not a list of conversations');
  }
  return body;
}
