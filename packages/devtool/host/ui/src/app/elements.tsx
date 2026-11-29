import { CornerDownRight } from 'lucide-react';

import {
  TurnRefusedError,
  defineElements,
  useAgent,
} from '@deepagents/react-genai';

function FollowUp({ question }: Record<string, unknown>) {
  const { submit } = useAgent();
  if (typeof question !== 'string' || question === '') return null;
  return (
    <button
      type="button"
      className="text-muted-foreground hover:bg-accent hover:text-accent-foreground my-1 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm transition-colors"
      onClick={() =>
        // The chat's error already shows a refused turn, and an aborted one is the user's own Stop.
        void submit({ prompt: question, persistedPrompt: question }).catch(
          (error: unknown) => {
            if (TurnRefusedError.isInstance(error)) return;
            if (error instanceof Error && error.name === 'AbortError') return;
            throw error;
          },
        )
      }
    >
      <CornerDownRight className="size-3.5" />
      {question}
    </button>
  );
}

export const INTERACTIVE_ELEMENTS = defineElements([
  {
    name: 'followup',
    description:
      'Suggest a follow-up question the user is likely to ask next. Renders as a clickable chip that sends the question as the next message. Example: <followup question="How do I undo this?" />',
    allowedAttributes: ['question'],
    component: FollowUp,
  },
]);
