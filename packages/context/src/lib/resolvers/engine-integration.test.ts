import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  ContextEngine,
  InMemoryContextStore,
  XmlRenderer,
  fragment,
  hint,
  role,
} from '@deepagents/context';

import { buildSandbox } from '../../../test/helpers/build-sandbox.ts';

const newEngine = () =>
  new ContextEngine({
    store: new InMemoryContextStore(),
    chatId: 'resolver-test',
    userId: 'user-1',
  });

describe('engine + resolver chain integration', () => {
  it('materializes async loaders in resolve()', async () => {
    const engine = newEngine();
    engine.set(
      role('You are a helper.'),
      fragment('readme', async () => 'project documentation'),
    );

    const { systemPrompt } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    assert.strictEqual(
      systemPrompt,
      new XmlRenderer().render([
        role('You are a helper.'),
        fragment('readme', 'project documentation'),
      ]),
    );
  });

  it('renders each fragment an async loader returns once, under the loader fragment', async () => {
    const engine = newEngine();
    engine.set(
      fragment('record_schema', async () => [
        fragment('meddit', { name: 'database', data: 'meddit' }),
      ]),
    );

    const { systemPrompt } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    assert.strictEqual(
      systemPrompt,
      `<record_schema>
  <meddit>
    <database>meddit</database>
  </meddit>
</record_schema>`,
    );
  });

  it('caches resolved values across resolve() calls', async (t) => {
    const engine = newEngine();
    const sandbox = await buildSandbox();
    const loader = t.mock.fn(async () => 'loaded-once');
    engine.set(fragment('cached', loader));

    await engine.resolve({ renderer: new XmlRenderer(), sandbox });
    await engine.resolve({ renderer: new XmlRenderer(), sandbox });

    assert.strictEqual(loader.mock.callCount(), 1);
  });

  it('passes the sandbox through to the loader', async () => {
    const engine = newEngine();
    const sandbox = await buildSandbox();
    let capturedSandbox: unknown = null;
    engine.set(
      fragment('probe', async (ctx) => {
        capturedSandbox = ctx.sandbox;
        return 'ok';
      }),
    );

    await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox,
    });

    assert.strictEqual(capturedSandbox, sandbox);
  });

  it('resolves a shared lazy fragment independently in each engine', async () => {
    const firstSandbox = await buildSandbox();
    const secondSandbox = await buildSandbox();
    const shared = fragment('sandbox', async ({ sandbox }) =>
      sandbox === firstSandbox ? 'first' : 'second',
    );
    const first = newEngine().set(shared);
    const second = newEngine().set(shared);

    assert.match(
      (
        await first.resolve({
          renderer: new XmlRenderer(),
          sandbox: firstSandbox,
        })
      ).systemPrompt,
      /first/,
    );
    assert.match(
      (
        await second.resolve({
          renderer: new XmlRenderer(),
          sandbox: secondSandbox,
        })
      ).systemPrompt,
      /second/,
    );
  });

  it('rejects when a loader throws', async () => {
    const engine = newEngine();
    engine.set(
      fragment('broken', async () => {
        throw new Error('loader failed');
      }),
    );

    const sandbox = await buildSandbox();
    await assert.rejects(
      () =>
        engine.resolve({
          renderer: new XmlRenderer(),
          sandbox,
        }),
      /loader failed/,
    );
  });

  it('accepts a custom resolver chain via constructor', async () => {
    let customClaims = 0;
    let originalLoaderCalls = 0;
    class CountingResolver {
      readonly name = 'CountingResolver';
      canResolve(v: unknown): boolean {
        return typeof v === 'function';
      }
      async resolve() {
        customClaims += 1;
        return 'from-custom';
      }
    }

    const engine = new ContextEngine({
      store: new InMemoryContextStore(),
      chatId: 'custom-chain',
      userId: 'u',
      resolvers: [new CountingResolver()],
    });
    engine.set(
      fragment('x', async () => {
        originalLoaderCalls += 1;
        return 'from-original';
      }),
    );

    const { systemPrompt } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    assert.strictEqual(customClaims, 1);
    assert.strictEqual(originalLoaderCalls, 0);
    assert.ok(systemPrompt.includes('from-custom'));
    assert.ok(!systemPrompt.includes('from-original'));
  });

  it('passes the custom resolver chain on to a forked child', async () => {
    let customClaims = 0;
    class CountingResolver {
      readonly name = 'CountingResolver';
      canResolve(v: unknown): boolean {
        return typeof v === 'function';
      }
      async resolve() {
        customClaims += 1;
        return 'from-custom';
      }
    }

    const engine = new ContextEngine({
      store: new InMemoryContextStore(),
      chatId: 'custom-chain-parent',
      userId: 'u',
      resolvers: [new CountingResolver()],
    });
    engine.set(fragment('x', async () => 'from-original'));

    const { systemPrompt } = await engine.fork().resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    assert.strictEqual(customClaims, 1);
    assert.ok(systemPrompt.includes('from-custom'));
    assert.ok(!systemPrompt.includes('from-original'));
  });

  it('coexists with sync (non-loader) fragments', async () => {
    const engine = newEngine();
    engine.set(
      hint('Be brief.'),
      fragment('async-hint', async () => 'Use UTC timestamps.'),
    );

    const { systemPrompt } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });

    assert.strictEqual(
      systemPrompt,
      new XmlRenderer().render([
        hint('Be brief.'),
        fragment('async-hint', 'Use UTC timestamps.'),
      ]),
    );
  });

  it('inspect() materializes loaders before rendering', async () => {
    const engine = newEngine();
    const sandbox = await buildSandbox();
    engine.set(fragment('readme', async () => 'inspected-content'));

    const result = await engine.inspect({
      renderer: new XmlRenderer(),
      sandbox,
    });

    assert.strictEqual(
      result.rendered,
      new XmlRenderer().render([fragment('readme', 'inspected-content')]),
    );
  });
});
