import { Command, ExitError } from '@zukhruf/process';
import { DockerTestbed } from '@zukhruf/testing/docker';
import { type UIMessage, isTextUIPart } from 'ai';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

const person = { username: 'ada', password: 'tree-test' };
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
 * The demo as its README runs it: a fresh catalog and workspace volume, the
 * tables set up, the app served by `eve start` with the scripted models, each
 * of its processes running the mirror's leader. Disposal stops the app, then
 * removes every sandbox container that mounts the catalog, then the volumes.
 */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const testbed = new DockerTestbed({ environment: process.env });
    const skills = resources.use(await testbed.volume());
    const workspace = resources.use(await testbed.volume());
    const docker = await testbed.client({ signal });
    /** Each sandbox container of the run: every one mounts the catalog. */
    const sandboxes = async () => {
      const listed = await docker.containers.list({
        all: true,
        filters: { volume: [skills.name] },
      });
      const found = await Promise.all(
        listed.map(({ Id }) => docker.containers.find(Id)),
      );
      return found.filter((container) => container !== undefined);
    };
    resources.defer(async () => {
      for (const container of await sandboxes()) {
        await container.remove({ force: true });
      }
    });
    const database = resources.use(await worldDatabase(signal));
    const setupEnv = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'self-extending-agent-tree-test-1',
      TREE_USER: person.username,
      TREE_PASSWORD: person.password,
      OPERATOR_PASSWORD: 'operator-test',
      SKILLS_VOLUME: skills.name,
      WORKSPACE_VOLUME: workspace.name,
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
      /** A file of the shared volumes, as every sandbox sees it. */
      async read(path: string) {
        const [sandbox] = await sandboxes();
        assert.ok(sandbox, 'no sandbox container mounts the catalog');
        return Buffer.from(await sandbox.readFile(path, { signal })).toString();
      },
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
  'run.ts: the root, offered no bash and no hono in the catalog, commissions the skill and waits; the Skill Authority publishes skills/hono; the catalog lists it on the root’s next call, and a fresh General Task loads it with eve__skill and writes workspace/server.ts',
  { timeout: 600_000 },
  async (t) => {
    await using app = await served(t.signal);
    const task = 'Build a TypeScript API with Hono.';

    const run = await script('run.ts', app.env, [task]).run({
      signal: t.signal,
    });

    assert.equal(run.exitCode, 0, run.output);
    assert.deepEqual(
      run.stdout.match(/\[status\] \S+ \S+/g),
      [
        '[status] /root active',
        '[status] /root/author_hono active',
        '[status] /root/author_hono idle',
        '[status] /root/build_api active',
        '[status] /root/build_api idle',
        '[status] /root idle',
      ],
      run.output,
    );
    assert.deepEqual(
      run.stdout.match(/\[call\] \S+/g),
      [
        '[call] spawn_agent',
        '[call] wait_agent',
        '[call] spawn_agent',
        '[call] wait_agent',
      ],
      run.output,
    );
    const chatId = /^\[chat (?<id>[^\]]+)\]$/m.exec(run.stdout)?.groups?.id;
    assert.ok(chatId, run.output);
    assert.deepEqual(await chat(app.origin, chatId), [
      ['user', task],
      ['assistant', 'Built workspace/server.ts with the hono skill.'],
    ]);
    assert.equal(
      await app.read('/agent/skills/hono/SKILL.md'),
      [
        '---',
        'name: hono',
        'description: Build TypeScript HTTP APIs with Hono.',
        '---',
        '',
        '# Hono',
        '',
        'Export the app as the module default: export default app.',
        '',
      ].join('\n'),
    );
    assert.equal(
      await app.read('/agent/workspace/server.ts'),
      [
        "import { Hono } from 'hono';",
        '',
        'const app = new Hono();',
        'export default app;',
        '',
      ].join('\n'),
    );
  },
);
