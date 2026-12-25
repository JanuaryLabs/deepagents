import { untilAborted } from '@zukhruf/async';
import {
  type Container,
  ContainerNotFoundError,
  DockerEngineError,
} from '@zukhruf/docker';
import { waitFor } from '@zukhruf/testing/async';
import { DockerTestbed } from '@zukhruf/testing/docker';
import assert from 'node:assert';
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { describe, it } from 'node:test';

import {
  type ChatSandbox,
  type SandboxContext,
  SandboxTemplateNotFoundError,
} from '@deepagents/sandbox';
import {
  DockerSandboxEnvironment,
  DockerSandboxError,
} from '@deepagents/sandbox/docker';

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

/** The names of the containers that a build of the template has on the engine. */
async function buildContainers(template: string): Promise<string[]> {
  const client = await testbed.client();
  const containers = await client.containers.list({
    all: true,
    filters: { name: [template.replace(':', '-')] },
  });
  return containers.flatMap(({ Names }) => Names ?? []);
}

/** What the engine says of the build that `sandbox` is: its template, its container, its image and the container of its lease. */
async function inspectBuild(sandbox: ChatSandbox) {
  const client = await testbed.client();
  const hostname = await sandbox.readTextFile({ path: '/etc/hostname' });
  const buildId = String(hostname).trim();
  const build = await client.containers.inspect(buildId);
  const leaseId = String(build?.HostConfig?.PidMode).replace('container:', '');
  const lease = await client.containers.inspect(leaseId);
  assert.ok(build);
  assert.ok(lease);
  return {
    template: String(build.Name).replace(
      /^\/sandbox-template-(.+)-build$/,
      'sandbox-template:$1',
    ),
    buildId,
    image: build.Config?.Image,
    leaseId,
    leaseImage: lease.Config?.Image,
  };
}

/** Builds a template that has a layer of 100 MB, and removes the lease of the build as soon as the engine commits it. */
async function loseLeaseInCommit(
  environment: DockerSandboxEnvironment,
  signal: AbortSignal,
) {
  const client = await testbed.client();
  let template = '';
  let removal: Promise<void> | undefined;
  const [build] = await Promise.allSettled([
    environment.buildTemplate({
      key: randomUUID(),
      signal,
      prepare: async (sandbox) => {
        const inspected = await inspectBuild(sandbox);
        template = inspected.template;
        const written = await sandbox.run({
          command: 'head -c 100000000 /dev/urandom > /opt/layer',
        });
        assert.strictEqual(written.exitCode, 0, written.stderr);
        const lease = await client.containers.find(inspected.leaseId);
        // The engine pauses the container for the time of the commit.
        removal = waitFor(
          async () => {
            const info = await client.containers.inspect(inspected.buildId);
            assert.strictEqual(info?.State?.Paused, true);
          },
          { signal, interval: 5 },
        ).then(() => lease?.remove({ force: true, v: true }));
      },
    }),
  ]);
  await removal;
  return { template, build };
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

  it('leaves no build container and no key held when the process that builds is killed, so another process builds the template', async (t) => {
    const namespace = uniqueNamespace();
    const client = await testbed.client();
    const key = randomUUID();
    const templates: string[] = [];
    const program = `
      const { DockerSandboxEnvironment } = await import('@deepagents/sandbox/docker');
      await new DockerSandboxEnvironment({ namespace: process.env.NAMESPACE }).buildTemplate({
        key: process.env.KEY,
        prepare: async (sandbox) => {
          process.send(await sandbox.readTextFile({ path: '/etc/hostname' }));
          process.on('message', () => {});
          await new Promise(() => {});
        },
      });
    `;
    const builder = spawnChild(
      process.execPath,
      ['--no-warnings', '--input-type=module', '--eval', program],
      {
        cwd: import.meta.dirname,
        env: { ...process.env, NAMESPACE: namespace, KEY: key },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      },
    );
    const exited = once(builder, 'exit');
    let killed: Container | undefined;
    try {
      const message: unknown[] = await Promise.race([
        once(builder, 'message', { signal: t.signal }),
        exited.then(([code]: Array<number | null>) =>
          assert.fail(
            `the builder ended before prepare ran, with exit code ${String(code)}`,
          ),
        ),
      ]);
      killed = await client.containers.find(String(message.at(0)).trim());
      assert.ok(killed, 'prepare runs in a container');

      builder.kill('SIGKILL');
      await exited;
      await killed
        .wait({ condition: 'removed', signal: t.signal })
        .catch((error: unknown) => {
          if (!(error instanceof ContainerNotFoundError)) throw error;
        });

      const { calls, prepare } = seeding();
      const template = await new DockerSandboxEnvironment({
        namespace,
        container,
      }).buildTemplate({ key, prepare, signal: t.signal });
      templates.push(template);
      assert.deepStrictEqual(calls, ['prepare']);
      assert.deepStrictEqual(await buildContainers(template), []);
    } finally {
      builder.kill('SIGKILL');
      await exited;
      await killed?.remove({ force: true, v: true });
      await removeImages(templates);
    }
  });

  it('makes no template of a build that lost its lease while prepare ran, though prepare resolves, so the next build of the key runs prepare', async (t) => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
    });
    const templates: string[] = [];
    try {
      const key = randomUUID();
      let lost = '';
      await assert.rejects(
        environment.buildTemplate({
          key,
          prepare: async (sandbox) => {
            const { template, leaseId } = await inspectBuild(sandbox);
            lost = template;
            // Blocks this process until the lease is gone, so no event tells
            // the build of the loss before prepare resolves.
            execFileSync('docker', ['rm', '--force', leaseId]);
          },
        }),
        { name: 'LeaseLostError' },
      );
      assert.strictEqual(await imageId(lost), undefined);

      const { calls, prepare } = seeding();
      const template = await environment.buildTemplate({
        key,
        prepare,
        signal: t.signal,
      });
      templates.push(template);
      assert.deepStrictEqual(
        { template, calls },
        { template: lost, calls: ['prepare'] },
      );
    } finally {
      await removeImages(templates);
    }
  });

  it('rejects a build whose prepare ends the processes of the lease with LeaseLostError, and does not wait for the rest of prepare', async (t) => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
    });
    const ended = new AbortController();
    try {
      let lost = '';
      const build = environment.buildTemplate({
        key: randomUUID(),
        prepare: async (sandbox) => {
          lost = (await inspectBuild(sandbox)).template;
          await sandbox.run({ command: 'pkill -x cat' });
          await waitFor(() => assert.fail('prepare still works'), {
            signal: ended.signal,
          });
        },
      });

      await assert.rejects(untilAborted(build, t.signal), {
        name: 'LeaseLostError',
      });
      assert.deepStrictEqual(
        { image: await imageId(lost), left: await buildContainers(lost) },
        { image: undefined, left: [] },
      );
    } finally {
      ended.abort();
    }
  });

  it('rejects a build that loses its lease while the engine commits it with LeaseLostError and the error of the engine, or gives the complete template', async (t) => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
    });
    const client = await testbed.client();
    const templates: string[] = [];
    try {
      // The engine can finish the commit before the removal reaches it, so the
      // builds repeat until one loses the lease in time.
      let last = await loseLeaseInCommit(environment, t.signal);
      while (last.build.status === 'fulfilled') {
        templates.push(last.template);
        last = await loseLeaseInCommit(environment, t.signal);
      }

      const refused: unknown = last.build.reason;
      assert.ok(Error.isError(refused));
      assert.strictEqual(refused.name, 'LeaseLostError', refused.message);
      assert.ok(refused.cause instanceof DockerEngineError);
      assert.strictEqual(await imageId(last.template), undefined);
      const layers = await Promise.all(
        templates.map((Image) =>
          client.containers.run({
            ...container,
            Image,
            Cmd: ['wc', '-c', '/opt/layer'],
          }),
        ),
      );
      assert.deepStrictEqual(
        layers.map(({ stdout }) => stdout.trim()),
        templates.map(() => '100000000 /opt/layer'),
      );
    } finally {
      await removeImages(templates);
    }
  });

  it('makes no template when prepare ends the build container and not the lease, and does not call that a lost lease', async () => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
    });
    const templates: string[] = [];
    try {
      await assert.rejects(
        environment.buildTemplate({
          key: randomUUID(),
          prepare: async (sandbox) => {
            templates.push((await inspectBuild(sandbox)).template);
            await sandbox.run({ command: 'pkill -9 -x tail' });
          },
        }),
        { name: 'DockerSandboxError' },
      );
      assert.deepStrictEqual(await Promise.all(templates.map(imageId)), [
        undefined,
      ]);
    } finally {
      await removeImages(templates);
    }
  });

  it('makes no template when no command starts in a build container that still runs, and says so with the answer of the engine as the cause', async () => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container: { ...container, HostConfig: { PidsLimit: 20 } },
    });
    const client = await testbed.client();
    const templates: string[] = [];
    const filled: unknown[] = [];
    try {
      const [build] = await Promise.allSettled([
        environment.buildTemplate({
          key: randomUUID(),
          prepare: async (sandbox) => {
            const { template, buildId } = await inspectBuild(sandbox);
            templates.push(template);
            const { exitCode } = await sandbox.run({
              command:
                'for i in $(seq 17); do sleep 600 </dev/null >/dev/null 2>&1 & done',
            });
            const info = await client.containers.inspect(buildId);
            filled.push({ exitCode, running: info?.State?.Running });
          },
        }),
      ]);

      assert.deepStrictEqual(filled, [{ exitCode: 0, running: true }]);
      const [template] = templates;
      assert.ok(template);
      assert.strictEqual(build.status, 'rejected');
      const refused: unknown = build.reason;
      assert.ok(refused instanceof DockerSandboxError);
      const { name, message, cause } = refused;
      // The text of the engine differs between its versions, so only its
      // presence is compared.
      const answer =
        typeof cause === 'object' &&
        cause !== null &&
        'exitCode' in cause &&
        'output' in cause
          ? {
              exitCode: cause.exitCode,
              says: String(cause.output).trim() !== '',
            }
          : cause;
      assert.deepStrictEqual(
        { name, message, answer, image: await imageId(template) },
        {
          name: 'DockerSandboxError',
          message: `No command starts in the build container "${template.replace(':', '-')}-build" before its commit`,
          answer: { exitCode: 128, says: true },
          image: undefined,
        },
      );
    } finally {
      await removeImages(templates);
    }
  });

  it('holds a build with a container of the image that the build starts from, so it needs no other image', async () => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
    });
    const templates: string[] = [];
    try {
      const base = await environment.buildTemplate({
        key: randomUUID(),
        prepare: seeding().prepare,
      });
      templates.push(base);
      const images: unknown[] = [];

      const layered = await environment.withTemplate(base).buildTemplate({
        key: randomUUID(),
        prepare: async (sandbox) => {
          const { image, leaseImage } = await inspectBuild(sandbox);
          images.push({ image, leaseImage });
        },
      });
      templates.push(layered);

      assert.deepStrictEqual(images, [{ image: base, leaseImage: base }]);
    } finally {
      await removeImages(templates);
    }
  });

  it('rejects a build on an image that no registry has with ContainerCreationError, and one on a template that does not exist with SandboxTemplateNotFoundError', async () => {
    const image = `localhost:1/${randomUUID()}:none`;
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
      image,
    });
    const { calls, prepare } = seeding();

    await assert.rejects(
      environment.buildTemplate({ key: randomUUID(), prepare }),
      { name: 'ContainerCreationError', image },
    );
    await assert.rejects(
      environment
        .withTemplate(image)
        .buildTemplate({ key: randomUUID(), prepare }),
      { name: 'SandboxTemplateNotFoundError', template: image },
    );
    assert.deepStrictEqual(calls, []);
  });

  it('builds a template when a killed build left its container before the start', async (t) => {
    const environment = new DockerSandboxEnvironment({
      namespace: uniqueNamespace(),
      container,
    });
    const client = await testbed.client();
    const templates: string[] = [];
    try {
      const key = randomUUID();
      const { calls, prepare } = seeding();
      const template = await environment.buildTemplate({ key, prepare });
      templates.push(template);
      await client.images.remove(template, { force: true });
      await using _left = await client.containers.create(
        { ...container, Image: 'bash:5.3-alpine3.24' },
        { name: `${template.replace(':', '-')}-build` },
      );

      const rebuilt = await environment.buildTemplate({
        key,
        prepare,
        signal: t.signal,
      });

      assert.deepStrictEqual(
        { rebuilt, calls, left: await buildContainers(template) },
        { rebuilt: template, calls: ['prepare', 'prepare'], left: [] },
      );
    } finally {
      await removeImages(templates);
    }
  });

  it('builds a template for chat containers that have a restart policy', async () => {
    const namespace = uniqueNamespace();
    const environment = new DockerSandboxEnvironment({
      namespace,
      container: {
        ...container,
        HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
      },
    });
    const templates: string[] = [];
    try {
      const { prepare } = seeding();
      const template = await environment.buildTemplate({
        key: randomUUID(),
        prepare,
      });
      templates.push(template);

      await using opened = await environment
        .withTemplate(template)
        .open(chat('c'));
      assert.strictEqual(
        await opened.readTextFile({ path: 'workspace.txt' }),
        'in the workdir',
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
