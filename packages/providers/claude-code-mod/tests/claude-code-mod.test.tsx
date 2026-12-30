import type { ModelCompleteResult, On } from 'claude-code';
import { expect, mock, test } from 'claude-code/testing';

const answer = (text: string): ModelCompleteResult => ({
  isAnswered: true,
  text,
  usage: {
    input_tokens: 346,
    output_tokens: 79,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  },
  model: 'claude-haiku-5-5',
  isSchemaApplied: true,
});

const call = (id: string) => ({
  id,
  ask: {
    model: 'claude-haiku-5-5',
    prompt: `prompt ${id}`,
    maxTokens: 4096,
    effort: 'low',
    schema: { type: 'object', additionalProperties: false },
  },
});

type Answer = { readonly status: number; readonly text: string };

const asking = (id: string): Answer => ({
  status: 200,
  text: JSON.stringify(call(id)),
});
const taken: Answer = { status: 204, text: '' };
const refused: Answer = { status: 403, text: '' };

/**
 * The program that started the session. It gives each poll the next of `polls`
 * and then holds a poll open, as a program with no request does. A reply gets
 * `toReply`. `received` holds each message by its URL, and `polled` counts the
 * polls. After `clock.settle()`, what the mod has not sent, it never sends.
 */
function caller(on: On, polls: readonly Answer[], toReply = taken) {
  const received: Record<string, unknown> = {};
  const sockets = new Set<string | undefined>();
  const polled = { times: 0, afterFailure: 0 };
  const clock = mock.clock(on);
  mock.env(on, { DEEPAGENTS_CLAUDE_CODE_SOCKET: '/private/socket' });
  on('http.fetch', async (_, { url, init }) => {
    sockets.add(init?.socketPath);
    let response = toReply;
    if (typeof init?.body === 'string') {
      received[url] = JSON.parse(init.body);
      if (url === 'http://caller/failed') response = taken;
    } else {
      const next = polls[polled.times];
      polled.times += 1;
      if ('http://caller/failed' in received) polled.afterFailure += 1;
      response = next ?? (await new Promise<never>(() => undefined));
    }
    return { value: { ...response, ok: response.status < 300, headers: {} } };
  });
  return { clock, received, sockets, polled };
}

const start = { cwd: '/', surface: null, isInteractive: false } as const;

test('each request is asked as it was given, with a time limit, and its reply goes back under its id', async ($, on) => {
  const { clock, received, sockets } = caller(on, [asking('a'), asking('b')]);
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  const asked: unknown[] = [];
  const isSecondAsked = new Promise<undefined>((resolve) => {
    on('model.complete', async (_, e) => {
      asked.push(e);
      // The first reply waits for the second request, so both are out at once.
      if (e.prompt === 'prompt b') resolve(undefined);
      await isSecondAsked;
      return { value: answer(e.prompt) };
    });
  });

  await $.session.start(start);
  await clock.settle();

  expect(received).toEqual({
    'http://caller/a': answer('prompt a'),
    'http://caller/b': answer('prompt b'),
  });
  expect(asked).toEqual([
    expect.objectContaining({ ...call('a').ask, timeoutMs: 600_000 }),
    expect.objectContaining({ ...call('b').ask, timeoutMs: 600_000 }),
  ]);
  expect([...sockets]).toEqual(['/private/socket']);
});

test('a model call that rejects gives a reply that says why, and an empty poll is followed by the next one', async ($, on) => {
  const { clock, received } = caller(on, [taken, asking('a')]);
  on('session.start', (_, e) => ({ cwd: e.cwd }));

  await $.session.start(start);
  await clock.settle();

  expect(received).toEqual({
    'http://caller/a': {
      isAnswered: false,
      reason: 'refused',
      error: expect.stringContaining('model.complete'),
    },
  });
});

test('the first poll does not wait for the start hooks of other plugins', async ($, on) => {
  const { clock, polled } = caller(on, []);
  on('session.start', async (_, e) => {
    await clock.sleep(1000);
    return { cwd: e.cwd };
  });

  const session = $.session.start(start);
  await clock.settle();

  expect(polled.times).toBe(1);
  await clock.advance(1000);
  expect(await session).toEqual({ cwd: '/' });
});

test('a session that no program started with a socket asks nothing', async ($, on) => {
  let calls = 0;
  mock.env(on, {});
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('http.fetch', () => {
    calls += 1;
    throw new Error('no caller');
  });

  await $.session.start(start);

  expect(calls).toBe(0);
});

test('a poll that is refused ends the polls, and the caller hears why', async ($, on) => {
  const { clock, received, polled } = caller(on, [refused, refused]);
  on('session.start', (_, e) => ({ cwd: e.cwd }));

  await $.session.start(start);
  await clock.settle();

  expect(received).toEqual({
    'http://caller/failed': 'Error: http://caller/ answered HTTP 403',
  });
  expect(polled.times).toBe(1);
});

test('a reply that the caller does not take is a failure that the caller hears of, and it ends the polls', async ($, on) => {
  // More polls than a mod makes before it hears that its reply was refused.
  const polls = Array.from({ length: 100 }, () => asking('a'));
  const { clock, received, polled } = caller(on, polls, refused);
  on('session.start', (_, e) => ({ cwd: e.cwd }));
  on('model.complete', () => ({ value: answer('yes') }));

  await $.session.start(start);
  await clock.settle();

  expect(received).toEqual({
    'http://caller/a': answer('yes'),
    'http://caller/failed': 'Error: http://caller/a answered HTTP 403',
  });
  expect(polled.afterFailure).toBe(0);
});
