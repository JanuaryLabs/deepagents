import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';

import {
  envelopes,
  scriptedModel,
  text,
  toolCall,
  userText,
} from '@deepagents/eve-testing/model';

/**
 * The test's models, copied over `agent/lib/models.ts` before `eve build`.
 * The root follows its instructions: with no `hono` in the catalog it
 * commissions the skill and waits, then hands the task to General Task once
 * the catalog lists `hono`. The Skill Authority publishes the skill with
 * bash; General Task loads it with `eve__skill` and writes the server. Each
 * refuses to run when it is offered what it must not have.
 */

const description = 'Build TypeScript HTTP APIs with Hono.';
const guidance = 'Export the app as the module default: export default app.';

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

/** Whether the catalog announced to this call lists `hono`. */
function listsHono(prompt: LanguageModelV4Prompt): boolean {
  return JSON.stringify(prompt).includes(description);
}

function offered({ tools = [] }: LanguageModelV4CallOptions, name: string) {
  return tools.some((tool) => tool.name === name);
}

function root(options: LanguageModelV4CallOptions) {
  const { prompt } = options;
  if (offered(options, 'bash')) {
    throw new Error('The scripted root was offered bash');
  }
  const done = called(prompt);
  if (done.at(-1) === 'spawn_agent') {
    return toolCall('wait_agent', { timeout_ms: 120_000 });
  }
  const built = envelopes(prompt).filter(
    ({ type, sender }) =>
      type === 'FINAL_ANSWER' && sender === '/root/build_api',
  );
  if (built.length > 0) {
    return text(built.map(({ payload }) => payload));
  }
  if (listsHono(prompt)) {
    const request = userText(prompt.find(({ role }) => role === 'user'));
    return toolCall('spawn_agent', {
      agent_type: 'general-task',
      task_name: 'build_api',
      message: `${request} Use hono.`,
      fork_turns: 'none',
    });
  }
  if (done.length > 0) {
    throw new Error('The catalog does not list hono after its publication');
  }
  return toolCall('spawn_agent', {
    agent_type: 'skill-authority',
    task_name: 'author_hono',
    message: 'Create and publish a reusable hono skill for TypeScript APIs.',
    fork_turns: 'none',
  });
}

function skillAuthority({ prompt }: LanguageModelV4CallOptions) {
  if (called(prompt).includes('bash')) return text('Published skill "hono".');
  return toolCall('bash', {
    command: [
      'mkdir -p skills/.hono.tmp',
      `printf '%s\\n' '---' 'name: hono' 'description: ${description}' '---' '' '# Hono' '' '${guidance}' > skills/.hono.tmp/SKILL.md`,
      "grep -qx 'name: hono' skills/.hono.tmp/SKILL.md",
      'mv skills/.hono.tmp skills/hono',
    ].join(' && '),
  });
}

function generalTask(options: LanguageModelV4CallOptions) {
  const { prompt } = options;
  if (!listsHono(prompt) || !offered(options, 'eve__skill')) {
    throw new Error('The scripted general task was offered no hono skill');
  }
  const done = called(prompt);
  if (done.length === 0) return toolCall('eve__skill', { name: 'hono' });
  if (done.at(-1) === 'eve__skill') {
    const loaded = prompt.findLast(({ role }) => role === 'tool');
    if (!JSON.stringify(loaded).includes(guidance)) {
      throw new Error('eve__skill gave the general task no hono guidance');
    }
    return toolCall('bash', {
      command: `printf '%s\\n' "import { Hono } from 'hono';" '' 'const app = new Hono();' 'export default app;' > workspace/server.ts`,
    });
  }
  return text('Built workspace/server.ts with the hono skill.');
}

export const models = {
  root: {
    model: scriptedModel({ modelId: 'root-mock', answer: root }),
    modelContextWindowTokens: 64_000,
  },
  skillAuthority: {
    model: scriptedModel({
      modelId: 'skill-authority-mock',
      answer: skillAuthority,
    }),
    modelContextWindowTokens: 64_000,
  },
  generalTask: {
    model: scriptedModel({
      modelId: 'general-task-mock',
      answer: generalTask,
    }),
    modelContextWindowTokens: 64_000,
  },
};
