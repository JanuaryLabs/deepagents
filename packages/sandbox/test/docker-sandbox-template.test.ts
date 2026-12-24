import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import assert from 'node:assert';
import { randomUUID } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { describe, it } from 'node:test';

import {
  type ChatSandbox,
  type SandboxContext,
  SandboxTemplateNotFoundError,
} from '@deepagents/sandbox';
import { DockerSandboxEnvironment } from '@deepagents/sandbox/docker';

const testbed = new DockerTestbed({ environment: process.env });
const container = await testbed.defaults();

function chat(chatId: string): SandboxContext {
  return { chatId, userId: 'user-1' };
}

function uniqueNamespace(): string {
  return `test-${randomUUID()}`;
}

/** Removes every container of the test's namespace, by its label. */
async function removeNamespace(namespace: string): Promise<void> {
  const client = await testbed.client();
  const containers = await client.containers.list({
    all: true,
    filters: { label: [`deepagents.sandbox.namespace=${namespace}`] },
  });
  for (const { Id } of containers) {
    await (await client.containers.find(Id))?.remove({ force: true });
  }
}

/** Removes the template images, by their exact names. */
async function removeImages(templates: Iterable<string>): Promise<void> {
  const client = await testbed.client();
  for (const template of new Set(templates)) {
    await client.images.remove(template, { force: true });
  }
}

async function imageId(reference: string): Promise<string | undefined> {
  const client = await testbed.client();
  return (await client.images.inspect(reference))?.Id;
}

/** A prepare that seeds a file outside the workdir and one in it, and counts its runs. */
function seeding() {
  const calls: string[] = [];
  return {
    calls,
    prepare: async (sandbox: ChatSandbox) => {
      calls.push('prepare');
      const seeded = await sandbox.run({
        command: 'mkdir -p /opt/seed && echo seeded > /opt/seed/token.txt',
      });
      assert.strictEqual(seeded.exitCode, 0, seeded.stderr);
      await sandbox.writeTextFile({
        path: 'workspace.txt',
        content: 'in the workdir',
      });
    },
  };
}

describe('DockerSandboxEnvironment templates', () => {
  it('builds a template from what prepare left in a build sandbox, and a chat that withTemplate opens starts with those files under the same chat name', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    const templates: string[] = [];
    try {
      const { calls, prepare } = seeding();
      const template = await environment.buildTemplate({
        key: randomUUID(),
        prepare,
      });
      templates.push(template);

      await using opened = await environment
        .withTemplate(template)
        .open(chat('c'));
      await using resumed = await environment.resume(chat('c'));
      assert.deepStrictEqual(
        {
          token: await opened.readTextFile({ path: '/opt/seed/token.txt' }),
          workspace: await opened.readTextFile({ path: 'workspace.txt' }),
          resumed: await resumed.readTextFile({ path: 'workspace.txt' }),
          workdir: opened.defaultWorkingDirectory,
          calls,
        },
        {
          token: 'seeded\n',
          workspace: 'in the workdir',
          resumed: 'in the workdir',
          workdir: '/workspace',
          calls: ['prepare'],
        },
      );
    } finally {
      await removeNamespace(namespace);
      await removeImages(templates);
    }
  });

  it('gives the template a key already built, from another environment, without running prepare or building it again', async () => {
    const namespace = uniqueNamespace();
    const thisWorker = new DockerSandboxEnvironment({ namespace, container });
    const otherWorker = new DockerSandboxEnvironment({ namespace, container });
    const templates: string[] = [];
    try {
      const key = randomUUID();
      const first = seeding();
      const built = await thisWorker.buildTemplate({
        key,
        prepare: first.prepare,
      });
      templates.push(built);
      const builtId = await imageId(built);

      const second = seeding();
      const reused = await otherWorker.buildTemplate({
        key,
        prepare: second.prepare,
      });
      templates.push(reused);

      assert.deepStrictEqual(
        {
          reused,
          id: await imageId(reused),
          first: first.calls,
          second: second.calls,
        },
        {
          reused: built,
          id: builtId,
          first: ['prepare'],
          second: [],
        },
      );
    } finally {
      await removeNamespace(namespace);
      await removeImages(templates);
    }
  });

  it('makes one template for concurrent builds of one key, in one environment and across two, running prepare once', async (t) => {
    const namespace = uniqueNamespace();
    const thisWorker = new DockerSandboxEnvironment({ namespace, container });
    const otherWorker = new DockerSandboxEnvironment({ namespace, container });
    const templates: string[] = [];
    try {
      const key = randomUUID();
      const calls: string[] = [];
      const prepare = async (sandbox: ChatSandbox) => {
        calls.push('prepare');
        // The other two builds wait for this one, each on its own signal, so
        // the build ends only once both have found it in progress.
        await waitFor(
          () =>
            assert.strictEqual(
              signals.filter(
                (signal) => getEventListeners(signal, 'abort').length > 0,
              ).length,
              2,
            ),
          { signal: t.signal },
        );
        await sandbox.writeTextFile({ path: 'once.txt', content: 'once' });
      };
      const workers = [thisWorker, thisWorker, otherWorker];
      const signals = workers.map(() => AbortSignal.any([t.signal]));

      const built = await Promise.all(
        workers.map((worker, index) =>
          worker.buildTemplate({ key, prepare, signal: signals[index] }),
        ),
      );
      templates.push(...built);

      const [template] = built;
      assert.ok(template);
      const client = await testbed.client();
      const images = await client.images.list({
        filters: { reference: [template] },
      });
      assert.deepStrictEqual(
        { built, calls, images: images.length },
        {
          built: [template, template, template],
          calls: ['prepare'],
          images: 1,
        },
      );
    } finally {
      await removeNamespace(namespace);
      await removeImages(templates);
    }
  });

  it('names another template for another key, and for the same key on a template as the base', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    const templates: string[] = [];
    try {
      const key = randomUUID();
      const { calls, prepare } = seeding();
      const base = await environment.buildTemplate({ key, prepare });
      templates.push(base);
      const otherKey = await environment.buildTemplate({
        key: randomUUID(),
        prepare,
      });
      templates.push(otherKey);
      const layered = await environment.withTemplate(base).buildTemplate({
        key,
        prepare: async (sandbox) => {
          calls.push('layer');
          await sandbox.writeTextFile({ path: 'layer.txt', content: 'layer' });
        },
      });
      templates.push(layered);

      await using opened = await environment
        .withTemplate(layered)
        .open(chat('c'));
      assert.deepStrictEqual(
        {
          distinct: new Set([base, otherKey, layered]).size,
          workspace: await opened.readTextFile({ path: 'workspace.txt' }),
          layer: await opened.readTextFile({ path: 'layer.txt' }),
          calls,
        },
        {
          distinct: 3,
          workspace: 'in the workdir',
          layer: 'layer',
          calls: ['prepare', 'prepare', 'layer'],
        },
      );
    } finally {
      await removeNamespace(namespace);
      await removeImages(templates);
    }
  });

  it('rejects a build whose prepare fails with its error and leaves no template, so the next build of the key runs prepare', async (t) => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    const templates: string[] = [];
    try {
      const key = randomUUID();
      const failure = new Error('prepare failed');
      await assert.rejects(
        environment.buildTemplate({
          key,
          prepare: () => Promise.reject(failure),
        }),
        (error) => error === failure,
      );

      const { calls, prepare } = seeding();
      const template = await environment.buildTemplate({
        key,
        prepare,
        signal: t.signal,
      });
      templates.push(template);

      await using opened = await environment
        .withTemplate(template)
        .open(chat('c'));
      assert.deepStrictEqual(
        {
          calls,
          workspace: await opened.readTextFile({ path: 'workspace.txt' }),
        },
        { calls: ['prepare'], workspace: 'in the workdir' },
      );
    } finally {
      await removeNamespace(namespace);
      await removeImages(templates);
    }
  });

  it('rejects open and create from a template that does not exist with SandboxTemplateNotFoundError, pulls nothing and makes no container', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({ namespace, container });
    const missing = `sandbox-template:${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    try {
      const templated = environment.withTemplate(missing);

      await assert.rejects(templated.open(chat('c')), (error) => {
        assert.ok(error instanceof SandboxTemplateNotFoundError);
        assert.strictEqual(error.template, missing);
        return true;
      });
      await assert.rejects(templated.create(chat('c')), {
        name: 'SandboxTemplateNotFoundError',
      });

      const client = await testbed.client();
      assert.deepStrictEqual(
        {
          containers: await client.containers.list({
            all: true,
            filters: { label: [`deepagents.sandbox.namespace=${namespace}`] },
          }),
          image: await imageId(missing),
        },
        { containers: [], image: undefined },
      );
    } finally {
      await removeNamespace(namespace);
    }
  });
});
