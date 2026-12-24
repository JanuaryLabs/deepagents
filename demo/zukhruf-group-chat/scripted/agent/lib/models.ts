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
 * The manager writes the transcript, then gives the floor to community,
 * environment and budget in turn, each with the whole transcript as its task,
 * appends each `FINAL_ANSWER` to the transcript, and answers with the
 * speakers in order. A participant answers with how many contributions its
 * task held, and refuses to run when it is offered a file tool.
 */

const speakers = ['community', 'environment', 'budget'];

const transcriptPath = '/workspace/transcript.md';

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

/** Each participant's answer, in the order it reached the manager, as `[speaker, contribution]`. */
function contributions(prompt: LanguageModelV4Prompt): [string, string][] {
  return envelopes(prompt).flatMap(({ type, sender, payload }) =>
    type === 'FINAL_ANSWER' ? [[sender.split('/').at(-1) ?? '', payload]] : [],
  );
}

/** The proposal, then each contribution under its number and speaker. */
function transcript(prompt: LanguageModelV4Prompt): string {
  return [
    '# Group chat',
    '',
    '## Proposal',
    '',
    turnInput(prompt),
    '',
    '## Public discussion',
    ...contributions(prompt).flatMap(([speaker, contribution], index) => [
      '',
      `### ${index + 1}. ${speaker}`,
      '',
      contribution,
    ]),
    '',
  ].join('\n');
}

function manager({ prompt }: LanguageModelV4CallOptions) {
  const done = called(prompt);
  const spawned = done.filter((name) => name === 'spawn_agent').length;
  const answered = contributions(prompt).map(([speaker]) => speaker);
  const write = toolCall('write_file', {
    filePath: transcriptPath,
    content: transcript(prompt),
  });
  const last = done.at(-1);
  switch (last) {
    case undefined:
      return write;
    case 'write_file': {
      const next = speakers.at(spawned);
      if (next === undefined) {
        return text(`Speakers in order: ${answered.join(', ')}`);
      }
      return toolCall('spawn_agent', {
        agent_type: next,
        task_name: next,
        message: transcript(prompt),
        fork_turns: 'none',
      });
    }
    case 'spawn_agent':
      return toolCall('wait_agent', { timeout_ms: 120_000 });
    case 'wait_agent':
      return answered.length < spawned
        ? toolCall('wait_agent', { timeout_ms: 120_000 })
        : write;
  }
  throw new Error(`The scripted manager has no step after ${last}`);
}

function participant({ prompt, tools = [] }: LanguageModelV4CallOptions) {
  const files = tools.filter(({ name }) =>
    ['bash', 'read_file', 'write_file'].includes(name),
  );
  if (files.length > 0) {
    throw new Error(
      `The scripted participant was offered ${files.map(({ name }) => name).join(', ')}`,
    );
  }
  const system = prompt.flatMap((message) =>
    message.role === 'system' ? [message.content] : [],
  );
  const name = /You are the (?<name>\S+) participant/.exec(system.join('\n'))
    ?.groups?.name;
  if (name === undefined) {
    throw new Error('The scripted participant has no name in its instructions');
  }
  const heard = turnInput(prompt).match(/^### /gm)?.length ?? 0;
  return text(`${name} speaks after ${heard} contributions`);
}

export const models = {
  manager: {
    model: scriptedModel({ modelId: 'manager-mock', answer: manager }),
    modelContextWindowTokens: 64_000,
  },
  participant: {
    model: scriptedModel({ modelId: 'participant-mock', answer: participant }),
    modelContextWindowTokens: 64_000,
  },
};
