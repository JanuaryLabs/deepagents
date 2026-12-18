import { TemporaryFiles } from '@zukhruf/fs';
import { Command, ExitError } from '@zukhruf/process';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { type UIMessage, isTextUIPart } from 'ai';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

const person = { username: 'ada', password: 'dynamic-test' };
const authorization = `Basic ${Buffer.from(`${person.username}:${person.password}`).toString('base64')}`;

/** A node script of the demo, as its README runs it. */
function script(file: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  return new Command(
    process.execPath,
    [join(import.meta.dirname, file), ...args],
    { env, clock: globalThis, name: file },
  );
}

/**
 * The demo as its README runs it: a repository directory holding
 * `change.diff`, the tables set up, the app served by `eve start` with the
 * scripted models and the directory as its workspace, each of its processes
 * running the mirror's leader. Disposal stops the app, then removes every
 * sandbox container that mounts the directory, then the directory.
 */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const { path: workspace } = resources.use(
      await new TemporaryFiles().directory('dynamic-subagents-', {
        files: { 'change.diff': 'health endpoint answers ok\n' },
      }),
    );
    const docker = await new DockerTestbed({ environment: process.env }).client(
      { signal },
    );
    resources.defer(async () => {
      const listed = await docker.containers.list({
        all: true,
        filters: { volume: [workspace] },
      });
      for (const { Id } of listed) {
        await (await docker.containers.find(Id))?.remove({ force: true });
      }
    });
    const database = resources.use(await worldDatabase(signal));
    const setupEnv = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'dynamic-subagents-test-1',
      DYNAMIC_SUBAGENTS_USER: person.username,
      DYNAMIC_SUBAGENTS_PASSWORD: person.password,
      DYNAMIC_SUBAGENTS_WORKSPACE: workspace,
      OPERATOR_PASSWORD: 'operator-test',
    };
    const setup = await script('setup.ts', setupEnv).run({ signal });
    if (setup.exitCode !== 0) throw new ExitError('setup.ts', setup);
    const app = resources.use(
      await buildEveApp(
        {
          root: import.meta.dirname,
          overlays: [join(import.meta.dirname, 'scripted')],
        },
        { env: setupEnv, skipSandboxPrewarm: false, signal },
      ),
    );
    const { origin } = resources.use(await app.serve(setupEnv, signal));
    const env = { ...setupEnv, EVE_URL: origin };
    const moved = resources.move();
    return {
      origin,
      env,
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

const chatSchema = z.looseObject({ messages: z.array(z.custom<UIMessage>()) });

function text(message: UIMessage): string {
  return message.parts
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('');
}

/** Each message of the chat as `[role, text]`, as `GET /session/:chatId` reads it to the person. */
async function chat(origin: string, chatId: string) {
  const response = await fetch(`${origin}/session/${chatId}`, {
    headers: { authorization },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return chatSchema
    .parse(await response.json())
    .messages.map((message) => [message.role, text(message)]);
}

test(
  'run.ts: the coding agent loads its feature-development skill and spawns code-reviewer, the specialist built from subagents/code-reviewer.md, which is offered no skill and reads the change in the mounted workspace from its own container; its FINAL_ANSWER reaches the coding agent in the same turn',
  { timeout: 600_000 },
  async (t) => {
    await using app = await served(t.signal);
    const task = 'Review my change.';

    const run = await script('run.ts', app.env, [task]).run({
      signal: t.signal,
    });

    assert.equal(run.exitCode, 0, run.output);
    assert.deepEqual(
      run.stdout.match(/\[status\] \S+ \S+/g),
      [
        '[status] /root active',
        '[status] /root/review active',
        '[status] /root/review idle',
        '[status] /root idle',
      ],
      run.output,
    );
    assert.deepEqual(
      run.stdout.match(/\[call\] \S+/g),
      ['[call] feature-development', '[call] spawn_agent', '[call] wait_agent'],
      run.output,
    );
    const chatId = /^\[chat (?<id>[^\]]+)\]$/m.exec(run.stdout)?.groups?.id;
    assert.ok(chatId, run.output);
    assert.deepEqual(await chat(app.origin, chatId), [
      ['user', task],
      [
        'assistant',
        'Reviewer answered:\n/root/review FINAL_ANSWER: No findings in change.diff: health endpoint answers ok',
      ],
    ]);
  },
);
