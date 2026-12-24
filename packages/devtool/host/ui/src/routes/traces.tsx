import { useCallback } from 'react';
import {
  type LoaderFunctionArgs,
  generatePath,
  useLoaderData,
  useNavigate,
  useParams,
} from 'react-router';

import type { ZukhrufHistoryItem } from '@deepagents/react-genai';

import { loadRuntime } from '../app/runtime-data.ts';
import { TracesView } from '../traces/view.tsx';
import { ConversationSummary } from './history.tsx';

export async function loader({ params, request }: LoaderFunctionArgs) {
  const runtime = await loadRuntime(request.signal);
  return {
    ...runtime,
    conversation:
      runtime.history.find(
        ({ chatId, userId }) =>
          chatId === params.chatId && userId === params.userId,
      ) ?? runtime.history.at(0),
  };
}

export function TracesRoute() {
  const { conversation, transport } = useLoaderData<typeof loader>();
  const tracesHref = transport?.capabilities.traces?.href;
  return conversation && tracesHref !== undefined && tracesHref !== '' ? (
    <ConversationTraces conversation={conversation} href={tracesHref} />
  ) : conversation ? (
    <ConversationSummary conversation={conversation} />
  ) : null;
}

function ConversationTraces({
  conversation,
  href,
}: {
  conversation: ZukhrufHistoryItem;
  href: string;
}) {
  const { traceId } = useParams();
  const navigate = useNavigate();
  const selectTrace = useCallback(
    (nextTraceId: string, replace: boolean) => {
      void navigate(
        generatePath('/history/:userId/:chatId/traces/:traceId', {
          chatId: conversation.chatId,
          traceId: nextTraceId,
          userId: conversation.userId,
        }),
        { replace },
      );
    },
    [conversation.chatId, conversation.userId, navigate],
  );
  return (
    <TracesView
      conversation={conversation}
      href={href}
      traceId={traceId}
      onTraceId={selectTrace}
    />
  );
}
