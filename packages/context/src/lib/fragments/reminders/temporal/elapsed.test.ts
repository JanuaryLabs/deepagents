import { createClock } from '@sinonjs/fake-timers';
import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  ContextEngine,
  InMemoryContextStore,
  XmlRenderer,
  assistantText,
  elapsedExceeds,
  reminder,
  user,
} from '@deepagents/context';

import { buildSandbox } from '../../../../../test/helpers/build-sandbox.ts';
import { DateFollowsClock } from '../../../../../test/helpers/date-follows-clock.ts';
import { getTextParts } from '../../../text.ts';

async function lastUserText(engine: ContextEngine): Promise<string> {
  const { messages } = await engine.resolve({
    renderer: new XmlRenderer(),
    sandbox: await buildSandbox(),
  });
  const last = messages.at(-1);
  assert.ok(last);
  return getTextParts(last).join('');
}

describe('elapsedExceeds', () => {
  it('fires when elapsed since last user message exceeds threshold', async () => {
    const clock = createClock(Date.parse('2026-05-06T10:00:00Z'));
    await DateFollowsClock.run(clock, async () => {
      const engine = new ContextEngine({
        store: new InMemoryContextStore(),
        chatId: 'elapsed-above',
        userId: 'u1',
      });
      engine.set(user('turn 1'), assistantText('reply'));
      await engine.save();

      clock.tick(60_001);

      engine.set(
        reminder('idle', { when: elapsedExceeds(60_000) }),
        user('turn 2'),
      );
      await engine.save();

      assert.ok((await lastUserText(engine)).includes('idle'));
    });
  });

  it('fires AT the threshold (>= semantics)', async () => {
    const clock = createClock(Date.parse('2026-05-06T10:00:00Z'));
    await DateFollowsClock.run(clock, async () => {
      const engine = new ContextEngine({
        store: new InMemoryContextStore(),
        chatId: 'elapsed-at',
        userId: 'u1',
      });
      engine.set(user('turn 1'), assistantText('reply'));
      await engine.save();

      clock.tick(60_000);

      engine.set(
        reminder('at-threshold', { when: elapsedExceeds(60_000) }),
        user('turn 2'),
      );
      await engine.save();

      assert.ok((await lastUserText(engine)).includes('at-threshold'));
    });
  });

  it('does NOT fire when elapsed is below threshold', async () => {
    const clock = createClock(Date.parse('2026-05-06T10:00:00Z'));
    await DateFollowsClock.run(clock, async () => {
      const engine = new ContextEngine({
        store: new InMemoryContextStore(),
        chatId: 'elapsed-below',
        userId: 'u1',
      });
      engine.set(user('turn 1'), assistantText('reply'));
      await engine.save();

      clock.tick(30_000);

      engine.set(
        reminder('idle', { when: elapsedExceeds(60_000) }),
        user('turn 2'),
      );
      await engine.save();

      assert.ok(!(await lastUserText(engine)).includes('idle'));
    });
  });

  it('does NOT fire on first turn (elapsed undefined)', async () => {
    const engine = new ContextEngine({
      store: new InMemoryContextStore(),
      chatId: 'elapsed-first',
      userId: 'u1',
    });
    engine.set(reminder('idle', { when: elapsedExceeds(1) }), user('first'));
    await engine.save();

    assert.ok(!(await lastUserText(engine)).includes('idle'));
  });
});
