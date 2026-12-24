import type { UseChatHelpers } from '@ai-sdk/react';
import type {
  ChatOnDataCallback,
  ChatOnFinishCallback,
  ChatStatus,
  ChatTransport,
  UIMessage,
} from 'ai';
import {
  type ReactNode,
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { onStoredDraftsCleared } from '@deepagents/react-input/browser';

import type { ComponentRegistry } from '../tools/registry.ts';
import {
  type TurnAdmission,
  admissionTransport,
} from './admission-transport.ts';
import {
  ChatManager,
  type ChatSubmission,
  type TurnRefusal,
} from './chat-manager.ts';
import { useAgentChatSetup } from './chat.tsx';
import { isRunning } from './running.ts';
import type { ZukhrufChatTransport } from './zukhruf-chat-transport.ts';

export interface AgentConfigContextValue {
  chatId: string;
  registry?: ComponentRegistry;
  debugMode?: boolean;
  toggleDebugMode: () => void;
  clearChat: () => void;
  /** Starts a new chat, sending `submission` as its first message when given. */
  resetChat: (
    submission?: Pick<ChatSubmission, 'prompt' | 'persistedPrompt'>,
  ) => void;
  /**
   * Settles once the server accepts the turn, the message is queued or the
   * turn's outcome is unknown; rejects with `TurnRefusedError` when the server
   * refuses the turn, and when a file upload fails. The chat error shows the
   * refusal until a composer takes it back, as `ChatComposer` does.
   */
  submit: (submission: ChatSubmission) => Promise<void>;
  /**
   * A refused turn no submit was waiting on, a prefill's or a queued
   * follow-up's, until a composer takes it back; `ChatComposer` does.
   */
  refusedTurn: TurnRefusal | null;
  /** Takes `refusedTurn` and clears the chat error, so the refusal is reported once. */
  takeRefusedTurn: () => void;
  setChat: (messages: UIMessage[]) => void;
  getTriggeringUserMessage: (toolCallId: string) => UIMessage | null;
  getLastUserMessageId: () => string | null;
  /**
   * Stops the answer at once and resolves once the server has cancelled its
   * turn; rejects when the cancel fails, and the turn may still run. When the
   * server refuses the cancel, the chat resumes the turn's stream. A submit
   * made meanwhile is sent after the cancel settles, or after that resumed
   * turn ends.
   */
  stop: () => Promise<void>;
}

type AgentMessagesContextValue = Omit<
  UseChatHelpers<UIMessage>,
  | 'addToolResult'
  | 'experimental_queuedMessages'
  | 'experimental_removeQueuedMessage'
  | 'experimental_sendQueuedMessageNow'
>;

export interface MessageQueueValue {
  /** Messages that wait to be sent, in the order they will be sent. */
  messages: UIMessage[];
  /** Stop or an interrupted answer holds the queue: it waits for `resume` or the next send. */
  paused: boolean;
  /** Sends the first queued message; the rest follow it in order. */
  resume: () => Promise<void>;
  remove: (id: string) => void;
  clear: () => void;
}

const AgentConfigContext = createContext<AgentConfigContextValue | undefined>(
  undefined,
);
const AgentStatusContext = createContext<{
  status: ChatStatus;
  running: boolean;
}>({ status: 'ready', running: false });
const AgentMessagesContext = createContext<
  AgentMessagesContextValue | undefined
>(undefined);
const ChatManagerContext = createContext<ChatManager | null>(null);
const MessageQueueContext = createContext<MessageQueueValue | undefined>(
  undefined,
);
const AgentMetaContext = createContext<{ hasSubmitted: boolean } | undefined>(
  undefined,
);

export function AgentProvider({
  chatId,
  children,
  skipInitialView,
  debugMode: debugOn,
  registry,
  initialMessages,
  transport,
  resume,
  onData,
  onFinish,
  onResetChat,
}: {
  chatId: string;
  children: ReactNode;
  skipInitialView?: boolean;
  debugMode?: boolean;
  registry?: ComponentRegistry;
  initialMessages?: UIMessage[];
  transport: ChatTransport<UIMessage> &
    Pick<ZukhrufChatTransport, 'uploadFile' | 'cancel'>;
  /** Enable the AI SDK's automatic stream resumption. */
  resume?: boolean;
  /** Observes every streamed data part, transient ones included. */
  onData?: ChatOnDataCallback<UIMessage>;
  /** Observes response termination; inspect isAbort, isDisconnect, and isError. */
  onFinish?: ChatOnFinishCallback<UIMessage>;
  onResetChat: (chatId: string) => void;
}) {
  const admitRef = useRef<(admission: TurnAdmission) => void>(() => {});
  const sendingTransport = useMemo(
    () =>
      admissionTransport(transport, (admission) => admitRef.current(admission)),
    [transport],
  );
  const agent = useAgentChatSetup({
    chatId,
    transport: sendingTransport,
    registry,
    initialMessages,
    resume,
    onData,
    onFinish: (event) => {
      manager.finished(event);
      onFinish?.(event);
    },
  });

  const [debugMode, setDebugMode] = useState(debugOn);
  const toggleDebugMode = useCallback(() => setDebugMode((prev) => !prev), []);

  const onResetChatRef = useRef(onResetChat);
  useEffect(() => {
    onResetChatRef.current = onResetChat;
  }, [onResetChat]);
  const forwardResetChat = useCallback((id: string) => {
    onResetChatRef.current(id);
  }, []);

  const [queueInterrupted, setQueueInterrupted] = useState(false);
  const [runnerBusy, setRunnerBusy] = useState(false);
  const [refusedTurn, setRefusedTurn] = useState<TurnRefusal | null>(null);
  const [manager] = useState(
    () =>
      new ChatManager({
        chat: agent,
        uploadFile: transport.uploadFile.bind(transport),
        cancel: transport.cancel.bind(transport),
        onResetChat: forwardResetChat,
        onQueueInterrupted: setQueueInterrupted,
        onRunningWork: setRunnerBusy,
        onTurnRefused: setRefusedTurn,
      }),
  );
  manager.bind(agent);
  useEffect(() => {
    admitRef.current = manager.admit;
  }, [manager]);

  useEffect(() => manager.initialize(chatId), [manager, chatId]);
  useEffect(
    () =>
      onStoredDraftsCleared(() => {
        manager.draftsCleared();
        setRefusedTurn(null);
      }),
    [manager],
  );

  const managerMethods = useMemo(
    () => ({
      clearChat: () => manager.clearChat(),
      resetChat: (
        submission?: Pick<ChatSubmission, 'prompt' | 'persistedPrompt'>,
      ) => manager.resetChat(submission),
      submit: (submission: ChatSubmission) => manager.submit(submission),
      setChat: (messages: UIMessage[]) => manager.setChat(messages),
      getTriggeringUserMessage: (id: string) =>
        manager.getTriggeringUserMessage(id),
      getLastUserMessageId: () => manager.getLastUserMessageId(),
      stop: () => manager.stop(),
    }),
    [manager],
  );
  const takeRefusedTurn = useCallback(() => {
    setRefusedTurn(null);
    manager.clearError();
  }, [manager, setRefusedTurn]);

  const configValue = useMemo<AgentConfigContextValue>(
    () => ({
      chatId,
      registry,
      debugMode,
      toggleDebugMode,
      refusedTurn,
      takeRefusedTurn,
      ...managerMethods,
    }),
    [
      chatId,
      registry,
      debugMode,
      toggleDebugMode,
      refusedTurn,
      takeRefusedTurn,
      managerMethods,
    ],
  );

  // SDK methods change with the chat ID; snapshots stay stable until updated.
  const {
    id,
    messages,
    status,
    error,
    setMessages,
    sendMessage,
    regenerate,
    stop,
    resumeStream,
    clearError,
    addToolOutput,
    addToolApprovalResponse,
  } = agent;
  const messagesValue = useMemo<AgentMessagesContextValue>(
    () => ({
      id,
      messages,
      status,
      error,
      setMessages,
      sendMessage,
      regenerate,
      stop,
      resumeStream,
      clearError,
      addToolOutput,
      addToolApprovalResponse,
    }),
    [
      id,
      messages,
      status,
      error,
      setMessages,
      sendMessage,
      regenerate,
      stop,
      resumeStream,
      clearError,
      addToolOutput,
      addToolApprovalResponse,
    ],
  );

  const queuedMessages = agent.experimental_queuedMessages;
  const queueValue = useMemo<MessageQueueValue>(
    () => ({
      messages: queuedMessages,
      paused: queueInterrupted && queuedMessages.length > 0,
      resume: () => manager.resumeQueue(),
      remove: (id) => manager.removeQueuedMessage(id),
      clear: () => manager.clearQueue(),
    }),
    [manager, queuedMessages, queueInterrupted],
  );

  const running = isRunning(agent.status, runnerBusy);
  const statusValue = useMemo(
    () => ({ status: agent.status, running }),
    [agent.status, running],
  );

  const hasSubmitted = !!skipInitialView || agent.messages.length > 0;
  const metaValue = useMemo(() => ({ hasSubmitted }), [hasSubmitted]);

  return (
    <ChatManagerContext value={manager}>
      <AgentConfigContext value={configValue}>
        <AgentStatusContext value={statusValue}>
          <AgentMessagesContext value={messagesValue}>
            <MessageQueueContext value={queueValue}>
              <AgentMetaContext value={metaValue}>{children}</AgentMetaContext>
            </MessageQueueContext>
          </AgentMessagesContext>
        </AgentStatusContext>
      </AgentConfigContext>
    </ChatManagerContext>
  );
}

export function useAgent() {
  const context = use(AgentConfigContext);
  if (context === undefined) {
    throw new Error('useAgent must be used within an AgentProvider');
  }
  return context;
}

/**
 * The AI SDK's `status`, and whether the chat runs: from a submit until the
 * server ends the turn, also while a Stop waits for the server's cancel and
 * `status` already reads `ready`. Gate input on `running`.
 */
export function useAgentStatus() {
  return use(AgentStatusContext);
}

export function useAgentMeta() {
  const meta = use(AgentMetaContext);
  if (meta === undefined) {
    throw new Error('useAgentMeta must be used within an AgentProvider');
  }
  return meta;
}

export function useAgentMessages() {
  const context = use(AgentMessagesContext);
  if (context === undefined) {
    throw new Error('useAgentMessages must be used within an AgentProvider');
  }
  return context;
}

/** The chat's queue: what waits to be sent, whether an interrupt holds it, and its controls. */
export function useMessageQueue(): MessageQueueValue {
  const queue = use(MessageQueueContext);
  if (queue === undefined) {
    throw new Error('useMessageQueue must be used within an AgentProvider');
  }
  return queue;
}

export function useChatManager() {
  const manager = use(ChatManagerContext);
  if (!manager) {
    throw new Error('useChatManager must be used within an AgentProvider');
  }
  return manager;
}
