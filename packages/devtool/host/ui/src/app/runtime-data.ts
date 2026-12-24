import { QueryClient } from '@tanstack/react-query';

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
  if (infoPath === undefined || infoPath === '') {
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
      queryFn: () => discovered.history({ signal }),
    });
    return { transport, history, historyError: false };
  } catch {
    return { transport, history: [], historyError: true };
  }
}
