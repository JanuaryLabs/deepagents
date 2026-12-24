import { createClock } from '@sinonjs/fake-timers';
import { describe, it } from '@zukhruf/parameterized-test';
import type { UIMessage } from 'ai';
import assert from 'node:assert';

import {
  ContextEngine,
  InMemoryContextStore,
  XmlRenderer,
  assistantText,
  dateReminder,
  isRecord,
  localeReminder,
  monthReminder,
  seasonReminder,
  temporalReminder,
  timeReminder,
  user,
  yearReminder,
} from '@deepagents/context';

import { buildSandbox } from '../../../../testing/build-sandbox.fixture.ts';
import { DateFollowsClock } from '../../../../testing/date-follows-clock.fixture.ts';
import { getTextParts } from '../../../text.ts';
import { requireUIMessage } from '../../../ui-message-guards.ts';

function getLastUserMessage(messages: UIMessage[]): UIMessage {
  const lastUser = messages
    .toReversed()
    .find((message) => message.role === 'user');
  assert.ok(lastUser, 'expected a user message');
  return lastUser;
}

describe('dateReminder', () => {
  it('injects date and day of week on first turn', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:30:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-1',
        userId: 'u1',
      });

      engine.set(dateReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));

      const datePart = parts.find((p) => p.includes('Date:')) ?? '';
      assert.notStrictEqual(datePart, '', 'should have a date part');
      assert.ok(datePart.includes('2026-03-27'), 'should include date');
      assert.ok(datePart.includes('Friday'), 'should include day of week');
      assert.ok(
        !datePart.includes('->'),
        'first turn should not include a diff',
      );
    });
  });

  it('skips when same day', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-skip',
        userId: 'u1',
      });

      engine.set(dateReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T20:00:00.000Z'));

      engine.set(dateReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        !allText.includes('Date:'),
        `Same-day should skip date reminder. Got: ${allText}`,
      );
    });
  });

  it('produces diff when day changes', async () => {
    const clock = createClock(Date.parse('2026-03-27T23:30:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-diff',
        userId: 'u1',
      });

      engine.set(dateReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-28T00:30:00.000Z'));

      engine.set(dateReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        allText.includes('date: 2026-03-27 -> 2026-03-28'),
        `expected date diff. Got: ${allText}`,
      );
      assert.ok(
        allText.includes('day of week: Friday -> Saturday'),
        `expected day-of-week diff. Got: ${allText}`,
      );
    });
  });

  it('respects custom timezone', async () => {
    const clock = createClock(Date.parse('2026-03-27T16:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-tz',
        userId: 'u1',
      });

      engine.set(dateReminder({ tz: 'Asia/Tokyo' }), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));
      const datePart = parts.find((p) => p.includes('Date:')) ?? '';

      assert.notStrictEqual(datePart, '', 'should have a date part');
      assert.ok(
        datePart.includes('2026-03-28'),
        `In Tokyo at UTC 16:00, date should be 2026-03-28. Got: ${datePart}`,
      );
    });
  });

  it('falls back to timezone from locale metadata when tz option is omitted', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-meta-tz',
        userId: 'u1',
      });

      engine.set(
        user({
          id: 'u-turn-1',
          role: 'user',
          parts: [{ type: 'text', text: 'turn 1' }],
          metadata: {
            locale: { language: 'Japanese', timeZone: 'Asia/Tokyo' },
          },
        }),
      );
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T16:00:00.000Z'));

      engine.set(dateReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join(' ');

      assert.ok(
        allText.includes('2026-03-28'),
        `dateReminder() with no tz should adopt Asia/Tokyo from locale metadata (UTC 16:00 = Tokyo next-day 01:00). Got: ${allText}`,
      );
    });
  });

  it('adopts locale tz from the same turn via user metadata (turn 1)', async () => {
    const clock = createClock(Date.parse('2026-03-27T16:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-meta-tz-turn1',
        userId: 'u1',
      });

      engine.set(
        dateReminder(),
        user({
          id: 'u-turn-1',
          role: 'user',
          parts: [{ type: 'text', text: 'turn 1' }],
          metadata: {
            locale: { language: 'Japanese', timeZone: 'Asia/Tokyo' },
          },
        }),
      );
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const allText = getTextParts(getLastUserMessage(messages)).join(' ');

      assert.ok(
        allText.includes('2026-03-28'),
        `dateReminder() with no tz should adopt Asia/Tokyo from current user metadata (UTC 16:00 = Tokyo 01:00 next day). Got: ${allText}`,
      );
    });
  });

  it('current message locale wins over last message locale', async () => {
    const clock = createClock(Date.parse('2026-03-26T16:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-current-wins',
        userId: 'u1',
      });

      engine.set(
        user({
          id: 'u-turn-1',
          role: 'user',
          parts: [{ type: 'text', text: 'turn 1' }],
          metadata: { locale: { language: 'English (US)', timeZone: 'UTC' } },
        }),
      );
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T16:00:00.000Z'));

      engine.set(
        dateReminder(),
        user({
          id: 'u-turn-2',
          role: 'user',
          parts: [{ type: 'text', text: 'turn 2' }],
          metadata: {
            locale: { language: 'Japanese', timeZone: 'Asia/Tokyo' },
          },
        }),
      );
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const allText = getTextParts(getLastUserMessage(messages)).join(' ');

      assert.ok(
        allText.includes('2026-03-28'),
        `currentMessage Tokyo locale should override lastMessage UTC locale (Tokyo date at UTC 2026-03-27T16:00 is 2026-03-28). Got: ${allText}`,
      );
    });
  });

  it('caller-supplied user metadata.locale survives save() unchanged', async () => {
    const clock = createClock(Date.parse('2026-03-27T16:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'preserve-caller-locale',
        userId: 'u1',
      });

      engine.set(
        localeReminder(),
        user({
          id: 'u-turn-1',
          role: 'user',
          parts: [{ type: 'text', text: 'turn 1' }],
          metadata: {
            locale: { language: 'Japanese', timeZone: 'Asia/Tokyo' },
          },
        }),
      );
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const persisted = getLastUserMessage(messages);

      assert.ok(isRecord(persisted.metadata));
      assert.deepStrictEqual(
        persisted.metadata.locale,
        { language: 'Japanese', timeZone: 'Asia/Tokyo' },
        'caller-supplied metadata.locale must flow through save() intact',
      );
    });
  });

  it('uses metadata tz for the change-detection predicate, not UTC', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'date-meta-when',
        userId: 'u1',
      });

      engine.set(
        user({
          id: 'u-turn-1',
          role: 'user',
          parts: [{ type: 'text', text: 'turn 1' }],
          metadata: {
            locale: { language: 'Japanese', timeZone: 'Asia/Tokyo' },
          },
        }),
      );
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T16:00:00.000Z'));

      engine.set(dateReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const allText = getTextParts(getLastUserMessage(messages)).join(' ');

      assert.ok(
        allText.includes('date: 2026-03-27 -> 2026-03-28'),
        `Tokyo crosses midnight between UTC 14:00 (Tokyo 23:00) and UTC 16:00 (Tokyo 01:00 next day); UTC stays on 2026-03-27 the whole time, so a UTC-based predicate would not fire. Got: ${allText}`,
      );
    });
  });
});

describe('timeReminder', () => {
  it('injects time on first turn', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:30:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'time-1',
        userId: 'u1',
      });

      engine.set(timeReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));
      const timePart = parts.find((p) => p.includes('Time:')) ?? '';

      assert.notStrictEqual(timePart, '', 'should have a time part');
      assert.ok(timePart.includes('14:30:00'), 'should include time');
    });
  });

  it('skips within the same hour', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'time-skip',
        userId: 'u1',
      });

      engine.set(timeReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T14:45:00.000Z'));

      engine.set(timeReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        !allText.includes('Time:'),
        `Same-hour should skip time reminder. Got: ${allText}`,
      );
    });
  });

  it('produces diff when hour changes', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:55:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'time-diff',
        userId: 'u1',
      });

      engine.set(timeReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T15:05:00.000Z'));

      engine.set(timeReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        allText.includes('hour: 14 -> 15'),
        `expected hour diff. Got: ${allText}`,
      );
    });
  });
});

describe('monthReminder', () => {
  it('injects month on first turn', async () => {
    const clock = createClock(Date.parse('2026-03-15T12:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'month-1',
        userId: 'u1',
      });

      engine.set(monthReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));
      const monthPart = parts.find((p) => p.includes('Month:')) ?? '';

      assert.notStrictEqual(monthPart, '', 'should have a month part');
      assert.ok(monthPart.includes('March'), 'should include month name');
    });
  });

  it('produces diff when month changes', async () => {
    const clock = createClock(Date.parse('2026-03-31T23:55:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'month-diff',
        userId: 'u1',
      });

      engine.set(monthReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-04-01T00:05:00.000Z'));

      engine.set(monthReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        allText.includes('month: March -> April'),
        `expected month diff. Got: ${allText}`,
      );
    });
  });
});

describe('yearReminder', () => {
  it('injects year on first turn', async () => {
    const clock = createClock(Date.parse('2026-06-15T12:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'year-1',
        userId: 'u1',
      });

      engine.set(yearReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));
      const yearPart = parts.find((p) => p.includes('Year:')) ?? '';

      assert.notStrictEqual(yearPart, '', 'should have a year part');
      assert.ok(yearPart.includes('2026'), 'should include year');
    });
  });

  it('produces diff when year changes', async () => {
    const clock = createClock(Date.parse('2026-12-31T23:55:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'year-diff',
        userId: 'u1',
      });

      engine.set(yearReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2027-01-01T00:05:00.000Z'));

      engine.set(yearReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        allText.includes('year: 2026 -> 2027'),
        `expected year diff. Got: ${allText}`,
      );
    });
  });
});

describe('seasonReminder', () => {
  it('injects season on first turn', async () => {
    const clock = createClock(Date.parse('2026-07-15T12:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'season-1',
        userId: 'u1',
      });

      engine.set(seasonReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));
      const seasonPart = parts.find((p) => p.includes('Season:')) ?? '';

      assert.notStrictEqual(seasonPart, '', 'should have a season part');
      assert.ok(seasonPart.includes('Summer'), 'should include season');
    });
  });

  it('produces diff when season changes', async () => {
    const clock = createClock(Date.parse('2026-05-31T23:55:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'season-diff',
        userId: 'u1',
      });

      engine.set(seasonReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-06-01T00:05:00.000Z'));

      engine.set(seasonReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join('');

      assert.ok(
        allText.includes('season: Spring -> Summer'),
        `expected season diff. Got: ${allText}`,
      );
    });
  });

  void it.each(
    [
      { date: '2026-01-15T00:00:00.000Z', expected: 'Winter' },
      { date: '2026-04-15T00:00:00.000Z', expected: 'Spring' },
      { date: '2026-07-15T00:00:00.000Z', expected: 'Summer' },
      { date: '2026-10-15T00:00:00.000Z', expected: 'Fall' },
      { date: '2026-12-01T00:00:00.000Z', expected: 'Winter' },
    ],
    ({ date, expected }) =>
      it(`computes the season of ${date} as ${expected}`, async () => {
        const clock = createClock(Date.parse(date));
        await DateFollowsClock.run(clock, async () => {
          const store = new InMemoryContextStore();
          const engine = new ContextEngine({
            store,
            chatId: `season-${date}`,
            userId: 'u1',
          });

          engine.set(seasonReminder(), user('hello'));
          await engine.save();

          const { messages } = await engine.resolve({
            renderer: new XmlRenderer(),
            sandbox: await buildSandbox(),
          });
          const allText = getTextParts(getLastUserMessage(messages)).join('');

          assert.ok(
            allText.includes(expected),
            `${date} should be ${expected}. Got: ${allText}`,
          );
        });
      }),
  );
});

describe('localeReminder', () => {
  it('renders language and timezone from current message metadata', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'locale-1',
      userId: 'u1',
    });

    engine.set(
      localeReminder(),
      user({
        id: 'u-1',
        role: 'user',
        parts: [{ type: 'text', text: 'hello' }],
        metadata: {
          locale: { language: 'Arabic (SA)', timeZone: 'Asia/Riyadh' },
        },
      }),
    );
    await engine.save();

    const { messages } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    const parts = getTextParts(getLastUserMessage(messages));
    const localePart = parts.find((p) => p.includes('Language:')) ?? '';

    assert.notStrictEqual(localePart, '', 'should have a locale part');
    assert.ok(localePart.includes('Arabic (SA)'), 'should include language');
    assert.ok(localePart.includes('Asia/Riyadh'), 'should include timezone');
    assert.ok(
      !localePart.includes('->'),
      'first turn should not include a diff',
    );
  });

  it('skips when no locale metadata is present', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'locale-no-metadata',
      userId: 'u1',
    });

    engine.set(localeReminder(), user('hello'));
    await engine.save();

    const { messages } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    const allText = getTextParts(getLastUserMessage(messages)).join('');

    assert.ok(
      !allText.includes('Language:'),
      `Reminder should skip when no locale metadata. Got: ${allText}`,
    );
  });

  it('skips when locale has not changed', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'locale-skip',
      userId: 'u1',
    });

    engine.set(localeReminder(), user('turn 1'));
    await engine.save();

    engine.set(assistantText('reply'));
    await engine.save();

    engine.set(localeReminder(), user('turn 2'));
    await engine.save();

    const { messages } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    const lastUser = getLastUserMessage(messages);
    const allText = getTextParts(lastUser).join('');

    assert.ok(
      !allText.includes('Language:'),
      `Same locale should skip. Got: ${allText}`,
    );
  });

  it('produces diff when locale changes', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'locale-diff',
      userId: 'u1',
    });

    engine.set(
      localeReminder(),
      user({
        id: 'u-turn-1',
        role: 'user',
        parts: [{ type: 'text', text: 'turn 1' }],
        metadata: { locale: { language: 'English (US)', timeZone: 'UTC' } },
      }),
    );
    await engine.save();

    engine.set(assistantText('reply'));
    await engine.save();

    engine.set(
      localeReminder(),
      user({
        id: 'u-turn-2',
        role: 'user',
        parts: [{ type: 'text', text: 'turn 2' }],
        metadata: {
          locale: { language: 'Arabic (SA)', timeZone: 'Asia/Riyadh' },
        },
      }),
    );
    await engine.save();

    const { messages } = await engine.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    const lastUser = getLastUserMessage(messages);
    const allText = getTextParts(lastUser).join('');

    assert.ok(
      allText.includes('language: English (US) -> Arabic (SA)'),
      `expected language diff. Got: ${allText}`,
    );
    assert.ok(
      allText.includes('timezone: UTC -> Asia/Riyadh'),
      `expected timezone diff. Got: ${allText}`,
    );
  });

  it('caller-supplied locale metadata persists for cross-turn comparison', async () => {
    const store = new InMemoryContextStore();
    const engine = new ContextEngine({
      store,
      chatId: 'locale-meta',
      userId: 'u1',
    });

    engine.set(
      localeReminder(),
      user({
        id: 'u-1',
        role: 'user',
        parts: [{ type: 'text', text: 'bonjour' }],
        metadata: { locale: { language: 'French', timeZone: 'Europe/Paris' } },
      }),
    );
    await engine.save();

    const storedMessages = await store.getMessages('locale-meta');
    const storedUser = storedMessages.find((m) => m.name === 'user');
    assert.ok(storedUser, 'expected a stored user message');

    const { metadata } = requireUIMessage(storedUser.data, 'stored user');
    assert.ok(isRecord(metadata), 'expected locale metadata');
    const { locale } = metadata;
    assert.ok(isRecord(locale), 'expected locale metadata');
    assert.strictEqual(locale.language, 'French');
    assert.strictEqual(locale.timeZone, 'Europe/Paris');
  });

  it('diffs across engine instances', async () => {
    const store = new InMemoryContextStore();

    const engine1 = new ContextEngine({
      store,
      chatId: 'locale-cross',
      userId: 'u1',
    });
    engine1.set(
      localeReminder(),
      user({
        id: 'u-turn-1',
        role: 'user',
        parts: [{ type: 'text', text: 'turn 1' }],
        metadata: { locale: { language: 'English (US)', timeZone: 'UTC' } },
      }),
    );
    await engine1.save();

    engine1.set(assistantText('reply'));
    await engine1.save();

    const engine2 = new ContextEngine({
      store,
      chatId: 'locale-cross',
      userId: 'u1',
    });
    engine2.set(
      localeReminder(),
      user({
        id: 'u-turn-2',
        role: 'user',
        parts: [{ type: 'text', text: 'turn 2' }],
        metadata: {
          locale: { language: 'Arabic (SA)', timeZone: 'Asia/Riyadh' },
        },
      }),
    );
    await engine2.save();

    const { messages } = await engine2.resolve({
      renderer: new XmlRenderer(),
      sandbox: await buildSandbox(),
    });
    const lastUser = getLastUserMessage(messages);
    const allText = getTextParts(lastUser).join('');

    assert.ok(
      allText.includes('language: English (US) -> Arabic (SA)'),
      `new engine instance should produce locale diff. Got: ${allText}`,
    );
    assert.ok(
      allText.includes('timezone: UTC -> Asia/Riyadh'),
      `new engine instance should produce timezone diff. Got: ${allText}`,
    );
  });
});

describe('temporalReminder', () => {
  it('returns an array of 5 temporal atom fragments', () => {
    const fragments = temporalReminder();
    assert.ok(Array.isArray(fragments), 'should return an array');
    assert.strictEqual(fragments.length, 5, 'should have 5 temporal atoms');
  });

  it('injects all temporal data on first turn', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:30:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'temp-all',
        userId: 'u1',
      });

      engine.set(...temporalReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const allText = getTextParts(getLastUserMessage(messages)).join(' ');

      assert.ok(allText.includes('2026-03-27'), 'should include date');
      assert.ok(allText.includes('Friday'), 'should include day');
      assert.ok(allText.includes('14:30:00'), 'should include time');
      assert.ok(allText.includes('March'), 'should include month');
      assert.ok(allText.includes('2026'), 'should include year');
      assert.ok(allText.includes('Spring'), 'should include season');
      assert.ok(
        !allText.includes('Language:'),
        'should not include locale (not part of temporalReminder)',
      );
    });
  });

  it('each atom fires independently on its own schedule', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'temp-independent',
        userId: 'u1',
      });

      engine.set(...temporalReminder(), user('turn 1'));
      await engine.save();

      engine.set(assistantText('reply'));
      await engine.save();

      clock.setSystemTime(Date.parse('2026-03-27T15:30:00.000Z'));

      engine.set(...temporalReminder(), user('turn 2'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join(' ');

      assert.ok(
        allText.includes('Time:'),
        'hour changed, timeReminder should fire',
      );
      assert.ok(
        !allText.includes('Date:'),
        'same day, dateReminder should not fire',
      );
      assert.ok(
        !allText.includes('Month:'),
        'same month, monthReminder should not fire',
      );
    });
  });

  it('passes custom timezone to all atoms', async () => {
    const clock = createClock(Date.parse('2026-03-27T16:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'temp-tz',
        userId: 'u1',
      });

      engine.set(
        ...temporalReminder({ tz: 'Asia/Tokyo' }),
        localeReminder(),
        user({
          id: 'u-hello',
          role: 'user',
          parts: [{ type: 'text', text: 'hello' }],
          metadata: {
            locale: { language: 'Japanese', timeZone: 'Asia/Tokyo' },
          },
        }),
      );
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const allText = getTextParts(getLastUserMessage(messages)).join(' ');

      assert.ok(
        allText.includes('2026-03-28'),
        `In Tokyo at UTC 16:00, date should be 2026-03-28. Got: ${allText}`,
      );
      assert.ok(allText.includes('Japanese'), 'should include custom language');
      assert.ok(
        allText.includes('Asia/Tokyo'),
        'should include custom timezone',
      );
    });
  });

  it('each atom appends inline reminder text', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:30:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'temp-parts',
        userId: 'u1',
      });

      engine.set(...temporalReminder(), user('hello'));
      await engine.save();

      const { messages } = await engine.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const parts = getTextParts(getLastUserMessage(messages));

      assert.strictEqual(parts.length, 1, 'Expected one inline text part');
      assert.ok(parts[0].includes('hello'), 'part should include user text');
      assert.ok(
        parts[0].includes('Date:'),
        'part should include date reminder',
      );
      assert.ok(
        parts[0].includes('Time:'),
        'part should include time reminder',
      );
      assert.ok(
        parts[0].includes('Month:'),
        'part should include month reminder',
      );
      assert.ok(
        parts[0].includes('Year:'),
        'part should include year reminder',
      );
      assert.ok(
        parts[0].includes('Season:'),
        'part should include season reminder',
      );
    });
  });

  it('diffs across engine instances', async () => {
    const clock = createClock(Date.parse('2026-03-27T14:30:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();

      const engine1 = new ContextEngine({
        store,
        chatId: 'temp-cross',
        userId: 'u1',
      });
      engine1.set(...temporalReminder(), user('turn 1'));
      await engine1.save();

      engine1.set(assistantText('reply'));
      await engine1.save();

      clock.setSystemTime(Date.parse('2026-03-28T14:30:00.000Z'));

      const engine2 = new ContextEngine({
        store,
        chatId: 'temp-cross',
        userId: 'u1',
      });
      engine2.set(...temporalReminder(), user('turn 2'));
      await engine2.save();

      const { messages } = await engine2.resolve({
        renderer: new XmlRenderer(),
        sandbox: await buildSandbox(),
      });
      const lastUser = getLastUserMessage(messages);
      const allText = getTextParts(lastUser).join(' ');

      assert.ok(
        allText.includes('date: 2026-03-27 -> 2026-03-28'),
        `new engine instance should produce diff. Got: ${allText}`,
      );
    });
  });

  it('is double-resolve safe after save', async () => {
    const clock = createClock(Date.parse('2026-06-15T12:00:00.000Z'));
    await DateFollowsClock.run(clock, async () => {
      const store = new InMemoryContextStore();
      const engine = new ContextEngine({
        store,
        chatId: 'temp-double',
        userId: 'u1',
      });

      engine.set(...temporalReminder(), user('hello'));
      await engine.save();

      const renderer = new XmlRenderer();
      const result1 = await engine.resolve({
        renderer,
        sandbox: await buildSandbox(),
      });
      const result2 = await engine.resolve({
        renderer,
        sandbox: await buildSandbox(),
      });

      const text1 = getTextParts(getLastUserMessage(result1.messages)).join('');
      const text2 = getTextParts(getLastUserMessage(result2.messages)).join('');

      const count1 = (text1.match(/Date:/g) ?? []).length;
      const count2 = (text2.match(/Date:/g) ?? []).length;

      assert.strictEqual(count1, 1, 'first resolve should have 1 date block');
      assert.strictEqual(
        count2,
        1,
        'second resolve should still have 1 date block',
      );
    });
  });
});
