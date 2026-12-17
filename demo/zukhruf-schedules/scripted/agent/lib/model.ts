import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { defineDynamic } from 'eve/models';

import {
  scriptedModel,
  text,
  toolCall,
  turnInput,
} from '@deepagents/eve-testing/model';

/**
 * The test's model, copied over `agent/lib/model.ts` before `eve build`.
 * "In a minute: <task>" schedules the task with a one-minute delay, and the
 * tool's result is answered "Scheduled."; "Scheduled task: <task>" is
 * answered "Done: <task>".
 */

function answer({ prompt }: LanguageModelV4CallOptions) {
  if (prompt.at(-1)?.role === 'tool') return text('Scheduled.');
  const asked = turnInput(prompt);
  const later = /^In a minute: (?<task>.+)$/.exec(asked)?.groups?.task;
  if (later !== undefined) {
    return toolCall('schedule__tasks__create', {
      name: 'task',
      expression: { type: 'delay', minutes: 1 },
      payload: { task: later },
    });
  }
  const due = /^Scheduled task: (?<task>.+)$/.exec(asked)?.groups?.task;
  if (due !== undefined) return text(`Done: ${due}`);
  throw new Error(`The scripted model has no answer for: ${asked}`);
}

const scripted = scriptedModel({ answer });

export const model = defineDynamic(() => ({
  model: scripted,
  modelContextWindowTokens: 64_000,
}));
