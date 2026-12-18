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
 * The coding agent loads its feature-development skill, spawns
 * `code-reviewer` with the person's message, waits for it, and answers with
 * the mail its turn was handed. The reviewer reads the change in the mounted
 * workspace and reports. Each refuses to run when its prompt is not its own:
 * only the coding agent is offered the skill, and the specialist answers only
 * as code-reviewer, whose instructions are its Markdown body.
 */

const skill =
  'Build a repository feature by discovering the current flow, resolving ambiguity, implementing the smallest fitting design, and reviewing the diff.';
const reviewStep = 'Spawn `code-reviewer` against the completed diff';
const reviewerBody =
  'Review the current repository diff without modifying files.';
const change = 'health endpoint answers ok';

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

/** Whether any part of the call, its system prompt included, offers the skill. */
function offersSkill(prompt: LanguageModelV4Prompt): boolean {
  return JSON.stringify(prompt).includes(skill);
}

/** The latest tool result, as the model reads it. */
function lastResult(prompt: LanguageModelV4Prompt): string {
  return JSON.stringify(prompt.findLast(({ role }) => role === 'tool'));
}

function root({ prompt }: LanguageModelV4CallOptions) {
  if (!offersSkill(prompt)) {
    throw new Error('The scripted coding agent was offered no skill');
  }
  const done = called(prompt);
  if (done.length === 0) {
    return toolCall('eve__skill', { name: 'feature-development' });
  }
  if (done.at(-1) === 'eve__skill') {
    if (!lastResult(prompt).includes(reviewStep)) {
      throw new Error('eve__skill gave the coding agent no review step');
    }
    return toolCall('spawn_agent', {
      agent_type: 'code-reviewer',
      task_name: 'review',
      message: turnInput(prompt),
      fork_turns: 'none',
    });
  }
  if (done.at(-1) === 'spawn_agent') {
    return toolCall('wait_agent', { timeout_ms: 120_000 });
  }
  return text(
    [
      'Reviewer answered:',
      ...envelopes(prompt).map(
        ({ sender, type, payload }) => `${sender} ${type}: ${payload}`,
      ),
    ].join('\n'),
  );
}

function specialist({ prompt }: LanguageModelV4CallOptions) {
  const system = prompt.flatMap((message) =>
    message.role === 'system' ? [message.content] : [],
  );
  if (!system.join('\n').includes(reviewerBody)) {
    throw new Error('The scripted specialist runs only as code-reviewer');
  }
  if (offersSkill(prompt)) {
    throw new Error(
      "The scripted reviewer was offered the coding agent's skill",
    );
  }
  if (called(prompt).length === 0) {
    return toolCall('bash', { command: 'cat workspace/change.diff' });
  }
  if (!lastResult(prompt).includes(change)) {
    throw new Error('The reviewer did not read the mounted workspace');
  }
  return text(`No findings in change.diff: ${change}`);
}

export const models = {
  root: {
    model: scriptedModel({ modelId: 'coding-agent-mock', answer: root }),
    modelContextWindowTokens: 64_000,
  },
  specialist: {
    model: scriptedModel({ modelId: 'specialist-mock', answer: specialist }),
    modelContextWindowTokens: 64_000,
  },
};
