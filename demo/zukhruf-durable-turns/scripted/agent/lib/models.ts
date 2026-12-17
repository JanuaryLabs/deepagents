import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';

import {
  envelopes,
  scriptedModel,
  text,
  toolCall,
  turnInput,
} from '@deepagents/eve-testing/model';

/**
 * The test's models, copied over `agent/lib/models.ts` before `eve build`.
 * The root spawns a specialist with the person's message, waits for it, and
 * answers with the mail its turn was handed; the specialist answers its task.
 * Each refuses to run when it is offered the wrong skills: only the
 * specialist has `explain-fifo`.
 */

/** The tools this conversation has called, in order. */
function called(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === 'assistant'
      ? message.content.flatMap((part) =>
          part.type === 'tool-call' ? [part.toolName] : [],
        )
      : [],
  );
}

/**
 * Each mail envelope handed to this conversation, as `<sender> <type>:
 * <payload>`. The specialist's answer can be handed to any of the root's
 * calls after its spawn, so the root reads the whole conversation.
 */
function mail(prompt: LanguageModelV4Prompt): string[] {
  return envelopes(prompt).map(
    ({ sender, type, payload }) => `${sender} ${type}: ${payload}`,
  );
}

/** Whether any part of the call, its system prompt included, names the skill. */
function offersFifoSkill(prompt: LanguageModelV4Prompt): boolean {
  return JSON.stringify(prompt).includes('explain-fifo');
}

function root({ prompt }: LanguageModelV4CallOptions) {
  if (offersFifoSkill(prompt)) {
    throw new Error("The scripted root was offered the specialist's skill");
  }
  const done = called(prompt);
  if (!done.includes('spawn_agent')) {
    return toolCall('spawn_agent', {
      agent_type: 'specialist',
      task_name: 'fifo',
      message: turnInput(prompt),
      fork_turns: 'none',
    });
  }
  if (!done.includes('wait_agent')) {
    return toolCall('wait_agent', { timeout_ms: 120_000 });
  }
  return text(['Specialist answered:', ...mail(prompt)].join('\n'));
}

function specialist({ prompt }: LanguageModelV4CallOptions) {
  if (!offersFifoSkill(prompt)) {
    throw new Error('The scripted specialist was offered no explain-fifo');
  }
  return text(`Strict FIFO: ${turnInput(prompt)}`);
}

export const models = {
  root: {
    model: scriptedModel({ modelId: 'root-mock', answer: root }),
    modelContextWindowTokens: 64_000,
  },
  specialist: {
    model: scriptedModel({ modelId: 'specialist-mock', answer: specialist }),
    modelContextWindowTokens: 64_000,
  },
};
