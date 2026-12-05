import { type ToolSet, type UIMessage, generateId } from 'ai';

export function messageToUiMessage(message: string): UIMessage {
  return {
    id: generateId(),
    role: 'user',
    parts: [
      {
        type: 'text',
        text: message,
      },
    ],
  };
}

export function toToolsContext<C>(tools: ToolSet, context: C) {
  return Object.fromEntries(
    Object.keys(tools).map((toolName) => [toolName, context]),
  );
}
