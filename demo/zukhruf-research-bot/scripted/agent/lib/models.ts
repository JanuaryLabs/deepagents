import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';

import {
  type ScriptedPart,
  handedMail,
  scriptedModel,
  text,
  toolCall,
  turnInput,
  turnInputAt,
} from '@deepagents/eve-testing/model';

/**
 * The test's models, copied over `agent/lib/models.ts` before `eve build`.
 * The root answers `Research: <query>` by spawning a planner and `Report` by
 * listing the mail its turn was handed; the planner spawns three researchers,
 * one per angle, and reasons over each mail its model calls are handed while
 * it runs; each researcher sends its finding to `/root` and answers it
 * to the planner. The researcher stands in for `openai.responses`, so eve
 * offers it OpenAI's hosted `web_search`, and it refuses to run without it.
 */

/** How many tool results this turn has had. */
function results(prompt: LanguageModelV4Prompt): number {
  return prompt
    .slice(turnInputAt(prompt))
    .filter((message) => message.role === 'tool').length;
}

/** Each mail envelope handed to this model call, as `<sender> <type>: <payload>`, sorted. */
function mail(prompt: LanguageModelV4Prompt): string[] {
  return handedMail(prompt)
    .map(({ sender, type, payload }) => `${sender} ${type}: ${payload}`)
    .sort();
}

/** The model's reasoning over the mail handed to this call, one line per envelope, ahead of its answer. */
function reading(
  prompt: LanguageModelV4Prompt,
  answer: ScriptedPart[],
): ScriptedPart[] {
  const handed = mail(prompt);
  if (handed.length === 0) return answer;
  return [
    { type: 'reasoning-start', id: 'reasoning-1' },
    { type: 'reasoning-delta', id: 'reasoning-1', delta: handed.join('\n') },
    { type: 'reasoning-end', id: 'reasoning-1' },
    ...answer,
  ];
}

function root({ prompt }: LanguageModelV4CallOptions) {
  if (results(prompt) > 0) {
    return text('Planning and research are running in the background.');
  }
  const asked = turnInput(prompt);
  const query = /^Research: (?<query>.+)$/.exec(asked)?.groups?.query;
  if (query !== undefined) {
    return toolCall('spawn_agent', {
      agent_type: 'planner',
      task_name: 'plan',
      message: query,
      fork_turns: 'none',
    });
  }
  if (asked === 'Report') return text(['Report:', ...mail(prompt)].join('\n'));
  throw new Error(`The scripted root has no answer for: ${asked}`);
}

function planner({ prompt }: LanguageModelV4CallOptions) {
  const query = turnInput(prompt);
  const dispatched = results(prompt);
  if (dispatched < 3) {
    const angle = dispatched + 1;
    return reading(
      prompt,
      toolCall('spawn_agent', {
        agent_type: 'researcher',
        task_name: `source-${angle}`,
        message: `Angle ${angle}: ${query}`,
        fork_turns: 'none',
      }),
    );
  }
  return reading(prompt, text(`Dispatched three angles on: ${query}`));
}

function researcher({ prompt, tools = [] }: LanguageModelV4CallOptions) {
  if (!tools.some((offered) => offered.name === 'web_search')) {
    throw new Error('The scripted researcher was offered no web_search');
  }
  const finding = turnInput(prompt).replace(/^Angle/, 'Finding');
  return results(prompt) === 0
    ? toolCall('send_message', { target: '/root', message: finding })
    : text(finding);
}

export const models = {
  root: {
    model: scriptedModel({ modelId: 'root-mock', answer: root }),
    modelContextWindowTokens: 64_000,
  },
  planner: {
    model: scriptedModel({ modelId: 'planner-mock', answer: planner }),
    modelContextWindowTokens: 64_000,
  },
  researcher: {
    model: scriptedModel({
      provider: 'openai.responses',
      modelId: 'researcher-mock',
      answer: researcher,
    }),
    modelContextWindowTokens: 64_000,
  },
};
