import { Command } from '@zukhruf/process';
import { TestClock } from '@zukhruf/testing/clock';
import {
  Output,
  UnsupportedFunctionalityError,
  createProviderRegistry,
  generateText,
} from 'ai';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';

import {
  ClaudeCodeError,
  type ClaudeCodeLimitState,
  claudeCode as readyClaudeCode,
} from '@deepagents/providers/claude-code';

import {
  allGone,
  claudeCodeOn,
  isRunning,
  send,
  settings,
  standInClaude,
  startCaller,
} from './stand-in-claude.ts';

/** Why a send stopped, with the code to branch on. */
const stopReason = (end: PromiseSettledResult<unknown>) => {
  if (end.status === 'fulfilled') return end.status;
  const reason: unknown = end.reason;
  return reason instanceof ClaudeCodeError
    ? `${reason.code}: ${reason.message}`
    : String(reason);
};

const yes = `answer({ rationale: 'same work', score: 1 })`;
const sameWork = { rationale: 'same work', score: 1 };
/** The start of a host that only a SIGKILL ends. */
const stubborn = `endsWithStdin = false;
  process.on('SIGTERM', () => logEvent('SIGTERM'));`;
const MINUTE = 60_000;
// The session window of the plan, and a quarter of an hour.
const LONGEST_WAIT = 315 * MINUTE;

test('a request is asked with its own settings and no credential but the plan login, and gives its reply with its usage', async () => {
  await using claude = await standInClaude(
    `const spent = Object.keys(process.env).filter((name) => /^(ANTHROPIC|CLAUDE_CODE_USE)_/.test(name));
    return answer(
      { rationale: [ask.model, ask.effort, ask.maxTokens, ask.prompt, ...spent].join(' '), score: 1 },
      { cache_read_input_tokens: 4, cache_creation_input_tokens: 50 },
    );`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  const reply = await generateText({
    ...settings,
    providerOptions: { anthropic: { effort: 'high' } },
    model: claudeCode('claude-haiku-5-5'),
    prompt: 'größer?\u2028',
  });

  assert.deepEqual(reply.output, {
    rationale: 'claude-haiku-5-5 high 4096 größer?\u2028 ANTHROPIC_BASE_URL',
    score: 1,
  });
  assert.deepEqual(
    [reply.usage.inputTokens, reply.usage.outputTokens],
    [400, 79],
  );
});

test('a schema is sent without the keywords that the API refuses', async () => {
  await using claude = await standInClaude(
    `const { value } = ask.schema.properties;
    return answer({ sent: JSON.stringify(value), value: { integer: 1, string: 'same' }[value.type] });`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  /** What the host is asked for in place of `value`. */
  const sent = async (value: z.ZodType) => {
    const { output } = await generateText({
      ...settings,
      output: Output.object({ schema: z.object({ sent: z.string(), value }) }),
      model: claudeCode('claude-haiku-5-5'),
      prompt: 'a',
    });
    return z.unknown().parse(JSON.parse(output.sent));
  };

  assert.deepEqual(
    [await sent(z.int()), await sent(z.string().min(2))],
    [
      {
        type: 'integer',
        description: 'minimum: -9007199254740991; maximum: 9007199254740991.',
      },
      { type: 'string', description: 'min length: 2.' },
    ],
  );
});

test('a session that spends another credential than the plan login is ended before it is asked', async (t) => {
  /** Why the send stopped, and whether the host was asked and still runs. */
  const stops = async (credential: unknown) => {
    await using claude = await standInClaude(
      `return ${yes};`,
      `credential = ${JSON.stringify(credential)};`,
    );
    const claudeCode = claudeCodeOn(claude.env);
    const [end] = await Promise.allSettled([send(claudeCode, ['a'])]);
    const pids = await claude.pids();
    if (end.status === 'rejected') await allGone(pids, t.signal);
    return {
      reason: stopReason(end),
      hosts: pids.length,
      asked: await claude.prompts(),
    };
  };
  const spends = (account: Readonly<Record<string, string>>) =>
    stops({
      subtype: 'success',
      response: { account: { ...account, email: 'person@example.com' } },
    });
  const stopped = (reason: string) => ({ reason, hosts: 1, asked: [] });
  const refused = (account: string) =>
    stopped(
      `no-plan-login: Claude Code does not spend a Claude plan login: ${account}`,
    );

  assert.deepEqual(
    {
      key: await spends({ apiKeySource: 'ANTHROPIC_API_KEY' }),
      keyBesideThePlan: await spends({
        subscriptionType: 'max',
        apiKeySource: 'apiKeyHelper',
        apiProvider: 'firstParty',
      }),
      token: await spends({
        subscriptionType: 'max',
        tokenSource: 'ANTHROPIC_AUTH_TOKEN',
        apiProvider: 'firstParty',
      }),
      cloud: await spends({ subscriptionType: 'max', apiProvider: 'bedrock' }),
      noPlan: await spends({ apiProvider: 'firstParty' }),
      nothing: await spends({}),
      noAnswer: await stops({ subtype: 'error', error: 'not signed in' }),
    },
    {
      key: refused('{"apiKeySource":"ANTHROPIC_API_KEY"}'),
      keyBesideThePlan: refused(
        '{"subscriptionType":"max","apiKeySource":"apiKeyHelper","apiProvider":"firstParty"}',
      ),
      token: refused(
        '{"subscriptionType":"max","tokenSource":"ANTHROPIC_AUTH_TOKEN","apiProvider":"firstParty"}',
      ),
      cloud: refused('{"subscriptionType":"max","apiProvider":"bedrock"}'),
      noPlan: refused('{"apiProvider":"firstParty"}'),
      nothing: refused('{}'),
      noAnswer: stopped(
        'no-plan-login: Claude Code cannot say which credential it spends: not signed in',
      ),
    },
  );
});

test('custom headers that hold a credential are refused before a host starts, without their value, and other headers pass', async () => {
  await using claude = await standInClaude(
    `return answer({ rationale: process.env.ANTHROPIC_CUSTOM_HEADERS, score: 1 });`,
  );
  const sendWith = async (headers: string) => {
    const claudeCode = claudeCodeOn({
      ...claude.env,
      ANTHROPIC_CUSTOM_HEADERS: headers,
    });
    const [end] = await Promise.allSettled([send(claudeCode, ['a'])]);
    return end.status === 'fulfilled' ? end.value : stopReason(end);
  };
  const refused =
    'no-plan-login: ANTHROPIC_CUSTOM_HEADERS holds an authorization or x-api-key header, which is another credential than the plan login';

  assert.deepEqual(
    {
      key: await sendWith('x-api-key: sk-secret'),
      token: await sendWith('x-pool: a\r\n Authorization : Bearer secret'),
    },
    { key: refused, token: refused },
  );
  assert.deepEqual(await claude.pids(), []);
  const others = 'x-pool: a\nx-note: authorization: none';
  assert.deepEqual(await sendWith(others), {
    a: { rationale: others, score: 1 },
  });
});

test('requests that are out at once get their own replies from one host', async () => {
  await using claude = await standInClaude(
    `if (ask.prompt === '0') await until(() => asked.includes('7'));
    return answer({ rationale: ask.prompt, score: 1 });`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const prompts = Array.from({ length: 20 }, (_, index) => String(index));

  const results = await send(claudeCode, prompts);

  assert.deepEqual(
    results,
    Object.fromEntries(
      prompts.map((prompt) => [prompt, { rationale: prompt, score: 1 }]),
    ),
  );
  assert.equal((await claude.pids()).length, 1);
});

test('a fault of one request fails that request alone, and it is asked once', async () => {
  await using claude = await standInClaude(
    `switch (ask.prompt) {
      case 'bad': return apiError('invalid_request', 400);
      case 'refused': return { isAnswered: false, reason: 'refused', error: 'the model is blocked' };
      default: return ${yes};
    }`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const prompts = ['good', 'bad', 'refused', 'also good'];

  const { bad, refused, ...answered } = await send(claudeCode, prompts);

  assert.deepEqual(answered, { good: sameWork, 'also good': sameWork });
  const name = 'AI_APICallError';
  assert.deepEqual(
    { bad, refused },
    {
      bad: {
        name,
        message: 'Claude Code: invalid_request (HTTP 400)',
        statusCode: 400,
      },
      refused: {
        name,
        message: 'Claude Code: the model is blocked',
        statusCode: undefined,
      },
    },
  );
  assert.deepEqual((await claude.prompts()).toSorted(), prompts.toSorted());
});

test('a paid reply that is unfit fails its request alone and keeps its usage, and it is asked once', async () => {
  await using claude = await standInClaude(
    `const used = { output_tokens: 4096 };
    switch (ask.prompt) {
      case 'no schema': return { ...${yes}, isSchemaApplied: false };
      case 'empty': return { isAnswered: false, reason: 'empty-reply', usage: ${yes}.usage };
      case 'cut to nothing': return { isAnswered: false, reason: 'empty-reply', usage: answer('', used).usage };
      case 'at the cap': return answer({ rationale: 'same work', score: 1 }, used);
      case 'under the cap': return answer({ rationale: 'same work', score: 1 }, { output_tokens: 4095 });
      case 'prose': return answer('Sure: {"rationale":"","score":1}');
    }`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const prompts = [
    'no schema',
    'empty',
    'cut to nothing',
    'at the cap',
    'under the cap',
    'prose',
  ];

  const results = await send(claudeCode, prompts);

  const name = 'AI_NoObjectGeneratedError';
  const cut = {
    name,
    message: 'Claude Code: the reply has 4096 tokens and the cap is 4096',
    finishReason: 'length',
    tokens: [346, 4096],
  };
  const stopped = { name, finishReason: 'stop', tokens: [346, 79] };
  assert.deepEqual(results, {
    'no schema': {
      ...stopped,
      message: 'Claude Code: the schema was not applied',
    },
    empty: { ...stopped, message: 'Claude Code: the reply has no text' },
    'cut to nothing': cut,
    'at the cap': cut,
    'under the cap': sameWork,
    prose: {
      ...stopped,
      message: 'No object generated: could not parse the response.',
    },
  });
  assert.deepEqual((await claude.prompts()).toSorted(), prompts.toSorted());
});

test('a short failure is asked again and then answered', async () => {
  await using claude = await standInClaude(
    `if (times > 1) return ${yes};
    return {
      overloaded: apiError('overloaded', 529),
      broken: apiError('server_error', 500),
      dropped: apiError('unknown', null),
      silent: { isAnswered: false, reason: 'aborted' },
    }[ask.prompt];`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const prompts = ['overloaded', 'broken', 'dropped', 'silent'];

  const results = await send(claudeCode, prompts);

  assert.deepEqual(
    results,
    Object.fromEntries(prompts.map((prompt) => [prompt, sameWork])),
  );
  assert.deepEqual(
    (await claude.prompts()).toSorted(),
    [...prompts, ...prompts].toSorted(),
  );
});

test('a rate limit is waited out without a try of the AI SDK, and then answered', async () => {
  await using claude = await standInClaude(
    `return times < 3 ? apiError('rate_limit', 429) : ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  const reply = await generateText({
    ...settings,
    model: claudeCode('claude-haiku-5-5'),
    maxRetries: 0,
    prompt: 'a',
  });

  assert.deepEqual(reply.output, sameWork);
  assert.deepEqual(await claude.prompts(), ['a', 'a', 'a']);
  assert.equal((await claude.pids()).length, 1);
});

test('a wait of minutes for the plan limit is told once for all requests, with its end, and again for a later send', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `const refusals = { 'for seconds': 3, 'for ever': Infinity }[ask.prompt] ?? 8;
    return times > refusals ? ${yes} : apiError('rate_limit', 429);`,
  );
  const told: (string | ClaudeCodeLimitState)[] = [];
  const claudeCode = claudeCodeOn(claude.env, {
    clock,
    onLimit: (state) => {
      told.push(state);
    },
  });
  await using _work = await claude.attachTo(clock, t.signal);

  for (const prompts of [
    ['for seconds'],
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
    ['for ever'],
    ['i'],
  ]) {
    told.push(prompts.join(' '));
    const sent = Promise.allSettled([send(claudeCode, prompts)]);
    await Promise.all(prompts.map((each) => claude.asked(each, 1, t.signal)));
    await clock.setSystemTime(Date.UTC(2026, 0, 1));
    await clock.until(sent);
  }

  const waits = [
    { status: 'waiting', until: '2026-01-01T05:15:00.000Z' },
    { status: 'over' },
  ];
  assert.deepEqual(told, [
    'for seconds',
    'a b c d e f g h',
    ...waits,
    'for ever',
    ...waits,
    'i',
    ...waits,
  ]);
});

test('the waits for a plan limit grow, and a limit longer than the session window stops the send, whatever the plan answers to others', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `return ask.prompt === 'a' ? apiError('rate_limit', 429) : ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env, { clock });
  await using _work = await claude.attachTo(clock, t.signal);
  const timesAsked = async () =>
    (await claude.prompts()).filter((prompt) => prompt === 'a').length;
  /** How often the request is asked again until the clock is at `end`. */
  const retriesUntil = async (end: number) => {
    const before = await timesAsked();
    await clock.tick(end - clock.performance.now());
    return (await timesAsked()) - before;
  };
  const rejected = assert.rejects(send(claudeCode, ['a']), {
    code: 'plan-limit',
    message:
      'The Claude plan refused a request for 5 hours and 15 minutes. A limit longer than its 5-hour window is a weekly limit, or a refusal of this route.',
  });
  await claude.asked('a', 1, t.signal);

  const early = await retriesUntil(40_000);
  const later = await retriesUntil(5 * MINUTE);
  const others = await send(claudeCode, ['b']);
  await retriesUntil(LONGEST_WAIT - 1);
  const last = await retriesUntil(LONGEST_WAIT);

  // 1 + 2 + 4 + 8 + 16 seconds pass before the fifth.
  assert.ok(early >= 1, `${early} in the first 40 seconds`);
  assert.ok(early <= 5, `${early} in the first 40 seconds`);
  // A wait as long as the longest one of the first 40 seconds gives 6 or more.
  assert.ok(later >= 1, `${later} until 5 minutes`);
  assert.ok(later <= 3, `${later} until 5 minutes`);
  assert.deepEqual(others, { b: sameWork });
  assert.equal(last, 1);
  await rejected;
});

test('a request that waits for a rate limit is answered by a new host when its own one ends', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `if (ask.prompt === 'b') {
      // The reply to the other request arrives before the end.
      await sleep(200);
      process.exit(3);
    }
    return times > 1 ? ${yes} : apiError('rate_limit', 429);`,
  );
  const claudeCode = claudeCodeOn(claude.env, { clock });
  const waiting = send(claudeCode, ['a']);
  await claude.asked('a', 1, t.signal);
  await assert.rejects(send(claudeCode, ['b']), { code: 'session-failed' });

  await clock.tick(1000);

  assert.deepEqual(await waiting, { a: sameWork });
  assert.equal((await claude.pids()).length, 2);
});

test('an onLimit that throws does not change the outcome of the request, and is a warning', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `return times > 8 ? ${yes} : apiError('rate_limit', 429);`,
  );
  const failure = new Error('the host cannot be told');
  const told = z.object({ code: z.string(), detail: z.string() });
  const warned: unknown[] = [];
  const onWarning = (warning: Error) => {
    if (warning.cause === failure) warned.push(told.parse(warning));
  };
  const claudeCode = claudeCodeOn(claude.env, {
    clock,
    onLimit: () => {
      throw failure;
    },
  });
  await using _work = await claude.attachTo(clock, t.signal);
  process.on('warning', onWarning);
  try {
    const sent = Promise.allSettled([send(claudeCode, ['a'])]);
    await claude.asked('a', 1, t.signal);
    await clock.until(sent);

    assert.deepEqual(await sent, [
      { status: 'fulfilled', value: { a: sameWork } },
    ]);
    // process.emitWarning delivers on the next tick.
    await setImmediate();
    const code = 'DEEPAGENTS_PROVIDERS_ON_LIMIT_FAILED';
    assert.deepEqual(warned, [
      { code, detail: 'waiting' },
      { code, detail: 'over' },
    ]);
  } finally {
    process.off('warning', onWarning);
  }
});

test('an abort ends the wait for a rate limit', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `return apiError('rate_limit', 429);`,
  );
  const claudeCode = claudeCodeOn(claude.env, { clock });
  await using _work = await claude.attachTo(clock, t.signal);
  const stop = new AbortController();
  const rejected = assert.rejects(
    generateText({
      ...settings,
      model: claudeCode('claude-haiku-5-5'),
      abortSignal: stop.signal,
      prompt: 'a',
    }),
    { message: 'the person stopped it' },
  );
  await claude.asked('a', 1, t.signal);
  await clock.tick(1000);
  assert.deepEqual(await claude.prompts(), ['a', 'a']);

  // The clock stands still from here, so the wait cannot run out.
  stop.abort(new Error('the person stopped it'));

  await rejected;
});

test('an abort ends a call that is in flight, and the next request is answered', async (t) => {
  await using claude = await standInClaude(
    `if (ask.prompt === 'a') await until(() => false);
    return ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const stop = new AbortController();
  const rejected = assert.rejects(
    generateText({
      ...settings,
      model: claudeCode('claude-haiku-5-5'),
      abortSignal: stop.signal,
      prompt: 'a',
    }),
    { message: 'the person stopped it' },
  );
  await claude.asked('a', 1, t.signal);

  stop.abort(new Error('the person stopped it'));

  await rejected;
  assert.deepEqual(await send(claudeCode, ['b']), { b: sameWork });
});

test('a fault that a person must clear, or that nobody knows yet, has a code and its reason, and is asked once', async () => {
  const stops = async (kind: string, status: number) => {
    await using claude = await standInClaude(
      `return apiError('${kind}', ${status});`,
    );
    const claudeCode = claudeCodeOn(claude.env);
    const [end] = await Promise.allSettled([send(claudeCode, ['a'])]);
    return [stopReason(end), (await claude.prompts()).length];
  };

  assert.deepEqual(
    [
      await stops('authentication_failed', 401),
      await stops('billing_error', 402),
      await stops('a_kind_of_next_year', 403),
      await stops('unknown', 400),
    ],
    [
      'authentication_failed (HTTP 401)',
      'billing_error (HTTP 402)',
      'a_kind_of_next_year (HTTP 403)',
      'unknown (HTTP 400)',
    ].map((fault) => [
      `request-failed: Claude Code cannot answer: ${fault}`,
      1,
    ]),
  );
});

test('a reply of an unknown shape has a code and its cause', async () => {
  await using claude = await standInClaude(
    `return { isAnswered: false, reason: 'a_reason_of_next_year' };`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  await assert.rejects(send(claudeCode, ['a']), (error) => {
    assert.ok(error instanceof ClaudeCodeError);
    assert.equal(error.code, 'request-failed');
    assert.ok(error.cause instanceof z.ZodError);
    return true;
  });
});

test('a setting that Claude Code would not apply is refused before a host starts', async () => {
  await using claude = await standInClaude(`return ${yes};`);
  const claudeCode = claudeCodeOn(claude.env);
  const request = {
    ...settings,
    model: claudeCode('claude-haiku-5-5'),
    prompt: 'a',
  };
  /** The settings that the refusal of a request names. */
  const refused = async (options: Parameters<typeof generateText>[0]) => {
    const [outcome] = await Promise.allSettled([generateText(options)]);
    return outcome.status === 'rejected' &&
      UnsupportedFunctionalityError.isInstance(outcome.reason)
      ? outcome.reason.functionality.split(', ')
      : outcome;
  };

  assert.deepEqual(
    {
      temperature: await refused({ ...request, temperature: 0 }),
      topP: await refused({ ...request, topP: 0.5 }),
      seed: await refused({ ...request, seed: 1 }),
      secondMessage: await refused({
        ...settings,
        model: request.model,
        messages: [
          { role: 'user', content: 'a' },
          { role: 'user', content: 'b' },
        ],
      }),
      system: await refused({ ...request, instructions: 'You are a judge' }),
      tools: await refused({
        ...request,
        tools: { search: { inputSchema: z.object({}) } },
      }),
      noCap: await refused({ ...request, maxOutputTokens: undefined }),
      noSchema: await refused({ ...request, output: undefined }),
      speed: await refused({
        ...request,
        providerOptions: { anthropic: { effort: 'low', speed: 'fast' } },
      }),
      beta: await refused({ ...request, headers: { 'anthropic-beta': 'x' } }),
    },
    {
      temperature: ['temperature'],
      topP: ['topP'],
      seed: ['seed'],
      secondMessage: ['prompt'],
      system: ['prompt', 'prompt.0.role', 'prompt.0.content'],
      tools: ['tools'],
      noCap: ['maxOutputTokens'],
      noSchema: ['responseFormat'],
      speed: ['providerOptions.anthropic.speed'],
      beta: ['headers.anthropic-beta'],
    },
  );
  await assert.rejects(
    async () =>
      request.model.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }],
      }),
    { name: 'AI_UnsupportedFunctionalityError', functionality: 'streaming' },
  );
  assert.deepEqual(await claude.pids(), []);
});

test('a host that ends stops the send with its exit code, and a later request starts a new one', async () => {
  await using claude = await standInClaude(
    `if (ask.prompt === 'b') process.exit(3);
    return ask.prompt === 'd' ? ${yes} : until(() => false);`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  await assert.rejects(send(claudeCode, ['a', 'b', 'c']), {
    code: 'session-failed',
    message: 'Claude Code ended (3)',
  });
  assert.equal((await claude.pids()).length, 1);
  assert.deepEqual(await send(claudeCode, ['d']), { d: sameWork });
  assert.equal((await claude.pids()).length, 2);
});

test('a host that ends stops the send while a child of it still holds its stdout', async () => {
  // In a group of its own, the child outlives the stop of the host.
  await using claude = await standInClaude(
    `const { spawn } = await import('node:child_process');
    const child = spawn('sleep', ['120'], {
      detached: true,
      stdio: ['ignore', 'inherit', 'ignore'],
    });
    log({ pid: child.pid });
    process.exit(3);`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  try {
    await assert.rejects(send(claudeCode, ['a']), {
      message: 'Claude Code ended (3)',
    });

    assert.deepEqual((await claude.pids()).map(isRunning), [false, true]);
  } finally {
    const child = (await claude.pids()).at(1);
    if (child !== undefined) process.kill(child, 'SIGKILL');
  }
});

test('a host that says why it cannot be used and ends stops the send with that reason, also when another child of its caller ends at the same time', async (t) => {
  /** Blocks this whole process until its child `pid` has ended, so nothing here hears of the end before. */
  const blockUntilEnded = (pid: number) => {
    const limit = performance.now() + 30_000;
    for (;;) {
      const { stdout } = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], {
        encoding: 'utf8',
      });
      // Z: it ended. l: a thread of it still runs, and its end is not told yet.
      if (/^Z[^l]*$/.test(stdout.trim())) return;
      if (performance.now() > limit) throw new Error(`${pid} did not end`);
    }
  };
  /** Why the send stopped. */
  const stops = async (credential: unknown) => {
    await using claude = await standInClaude(
      '',
      `process.once('SIGUSR2', () => {
        const response = ${JSON.stringify(credential)};
        process.stdout.write(
          JSON.stringify({ type: 'control_response', response }) + '\\n',
          () => process.exit(1),
        );
      });
      createInterface({ input: process.stdin }).once('line', () => log({ prompt: 'credential' }));
      await until(() => false);`,
    );
    await using other = await new Command(
      '/bin/sh',
      ['-c', 'read go; echo done'],
      { env: process.env, clock: globalThis },
    ).start({ stdout: 'stream', stderr: 'inherit' });
    const claudeCode = claudeCodeOn(claude.env);
    const sent = Promise.allSettled([send(claudeCode, ['a'])]);
    await claude.asked('credential', 1, t.signal);
    const host = (await claude.pids()).at(0);
    if (host === undefined) throw new Error('No host started');

    // On Linux, the end of one child tells Node.js the end of every child. The
    // host answers and ends while the line of the other child is handled, so
    // its end is heard before its answer is read.
    const handled = once(other.stdout, 'data').then(() => {
      process.kill(host, 'SIGUSR2');
      blockUntilEnded(host);
    });
    other.stdin.write('\n');
    blockUntilEnded(other.pid);
    await handled;

    const [end] = await sent;
    return stopReason(end);
  };

  assert.deepEqual(
    {
      noAnswer: await stops({ subtype: 'error', error: 'not signed in' }),
      key: await stops({
        subtype: 'success',
        response: { account: { apiKeySource: 'ANTHROPIC_API_KEY' } },
      }),
    },
    {
      noAnswer:
        'no-plan-login: Claude Code cannot say which credential it spends: not signed in',
      key: 'no-plan-login: Claude Code does not spend a Claude plan login: {"apiKeySource":"ANTHROPIC_API_KEY"}',
    },
  );
});

test('a host that never asks for a request is ended after a minute, and stops the send', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude('', `await until(() => false);`);
  const claudeCode = claudeCodeOn(claude.env, { clock });
  const rejected = assert.rejects(send(claudeCode, ['a']), {
    message:
      'Claude Code runs, but its mod claude-code-mod asked for no request in 60 seconds',
  });
  await claude.started(t.signal);

  await clock.tick(MINUTE);

  await rejected;
  await allGone(await claude.pids(), t.signal);
});

test('a host that lives but polls no more is ended after a minute, and stops the send', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `setTimeout(() => {
      isPolling = false;
      dropPoll();
      logEvent('polls no more');
    }, 100);
    await until(() => false);`,
  );
  const claudeCode = claudeCodeOn(claude.env, { clock });
  const message =
    'Claude Code runs, but its mod claude-code-mod asked for no request in 60 seconds';
  const first = assert.rejects(send(claudeCode, ['a']), { message });
  await claude.asked('a', 1, t.signal);
  claude.blockUntilLogged('polls no more');
  const second = assert.rejects(send(claudeCode, ['b']), { message });

  // The minute starts only when the provider hears that the poll closed.
  await clock.tick(5 * MINUTE);

  await Promise.all([first, second]);
  await allGone(await claude.pids(), t.signal);
});

test('a mod that gives up stops the send with its reason, and its host is ended', async (t) => {
  await using claude = await standInClaude(
    `await tellFailure('SyntaxError: no JSON');
    await until(() => false);`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  await assert.rejects(send(claudeCode, ['a']), {
    message: 'The mod claude-code-mod gave up: SyntaxError: no JSON',
  });

  await allGone(await claude.pids(), t.signal);
});

test('a call whose poll closed before it was written goes to the next poll', async (t) => {
  await using claude = await standInClaude(
    `if (ask.prompt === 'a') {
      setTimeout(() => {
        dropPoll();
        setTimeout(() => logEvent('dropped'), 50);
      }, 300);
      await until(() => asked.includes('b'));
    }
    return ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const first = send(claudeCode, ['a']);
  await claude.asked('a', 1, t.signal);
  // The provider is asked before it can hear that the poll closed.
  claude.blockUntilLogged('dropped');

  const { content } = await claudeCode('claude-haiku-5-5').doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'b' }] }],
    maxOutputTokens: settings.maxOutputTokens,
    responseFormat: { type: 'json', schema: { type: 'object' } },
    providerOptions: settings.providerOptions,
    headers: { 'user-agent': 'test' },
    abortSignal: t.signal,
  });

  assert.deepEqual(content, [{ type: 'text', text: JSON.stringify(sameWork) }]);
  assert.deepEqual(await first, { a: sameWork });
});

test('a host with no new request for longer than a poll can last polls again, and answers the next one', async (t) => {
  await using clock = new TestClock(t, 0);
  await using claude = await standInClaude(
    `if (ask.prompt === 'a') await until(() => asked.includes('b'));
    return ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env, { clock });
  const first = send(claudeCode, ['a']);
  await claude.asked('a', 1, t.signal);

  // Claude Code ends a fetch of a mod after ten minutes.
  await clock.tick(5 * MINUTE);
  await claude.logged('idle poll ended', t.signal);

  assert.deepEqual(await send(claudeCode, ['b']), { b: sameWork });
  assert.deepEqual(await first, { a: sameWork });
  assert.equal((await claude.pids()).length, 1);
});

test('a host that goes on writing its messages is not blocked by them', async () => {
  await using claude = await standInClaude(
    `const message = JSON.stringify({ type: 'keep_alive', padding: 'x'.repeat(1_000_000) });
    await new Promise((done, failed) => {
      process.stdout.write(message + '\\n', (error) => (error ? failed(error) : done()));
    });
    return ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  assert.deepEqual(await send(claudeCode, ['a']), { a: sameWork });
});

test('a host that ends before it says anything stops the send with its exit code', async () => {
  await using claude = await standInClaude('', `process.exit(4);`);
  const claudeCode = claudeCodeOn(claude.env);

  await assert.rejects(send(claudeCode, ['a']), {
    message: 'Claude Code ended (4)',
  });
});

test('a host that writes a line that is no JSON before its answer stops the send with a code and the cause', async () => {
  await using claude = await standInClaude(
    `return ${yes};`,
    `console.log('Welcome to the wrapper');`,
  );
  const claudeCode = claudeCodeOn(claude.env);

  await assert.rejects(send(claudeCode, ['a']), (error) => {
    assert.ok(error instanceof ClaudeCodeError);
    assert.equal(error.code, 'session-failed');
    assert.ok(error.cause instanceof SyntaxError);
    return true;
  });
});

test('a socket that cannot be opened rejects the request with its cause, and the caller lives', async () => {
  await using caller = await startCaller(
    process.env,
    `import { mkdirSync, readdirSync } from 'node:fs';
    // Longer than the path of a socket can be.
    process.env.TMPDIR += '/' + 'x'.repeat(120);
    mkdirSync(process.env.TMPDIR);
    const [{ reason }] = await Promise.allSettled([send(claudeCodeOn(process.env), ['a'])]);
    process.on('exit', () => {
      const left = readdirSync(process.env.TMPDIR).length;
      process.stderr.write([reason.code, reason.cause?.code, left].join(' '));
    });`,
  );

  assert.equal(await caller.stderr(), 'session-failed EINVAL 0');
  assert.equal(await caller.exitCode(), 0);
});

test('a session whose folder cannot be removed is a warning, and its caller lives', async () => {
  await using claude = await standInClaude(
    `const { chmodSync } = await import('node:fs');
    chmodSync(process.env.TMPDIR, 0o500);
    return ${yes};`,
  );
  await using caller = await startCaller(
    claude.env,
    `import { chmodSync } from 'node:fs';
    process.on('exit', () => chmodSync(process.env.TMPDIR, 0o700));
    process.on('warning', ({ code, cause }) => process.stderr.write(code + ' ' + cause.code));
    await send(claudeCodeOn(process.env), ['a']);`,
  );

  assert.equal(
    await caller.stderr(),
    'DEEPAGENTS_PROVIDERS_SESSION_CLEANUP_FAILED EACCES',
  );
  assert.equal(await caller.exitCode(), 0);
});

test('without a claude program, the send stops and names it', async () => {
  const claudeCode = claudeCodeOn({ PATH: '/nowhere' });

  await assert.rejects(send(claudeCode, ['a']), {
    name: 'ProgramNotFoundError',
    message: /claude.*PATH/,
  });
});

test('the last open request ends the host, and a later request starts a new one', async (t) => {
  await using claude = await standInClaude(
    `if (ask.prompt === 'a') await until(() => asked.includes('c'));
    return ${yes};`,
  );
  const claudeCode = claudeCodeOn(claude.env);
  const first = send(claudeCode, ['a']);
  await claude.asked('a', 1, t.signal);
  await send(claudeCode, ['b']);
  await send(claudeCode, ['c']);
  await first;

  const pids = await claude.pids();
  assert.equal(pids.length, 1);
  await allGone(pids, t.signal);
  assert.deepEqual(await send(claudeCode, ['d']), { d: sameWork });
  assert.equal((await claude.pids()).length, 2);
});

test('an abort while the host starts ends the host and rejects the request', async (t) => {
  await using claude = await standInClaude('', `await until(() => false);`);
  const stop = new AbortController();
  const rejected = assert.rejects(
    generateText({
      ...settings,
      model: claudeCodeOn(claude.env)('claude-haiku-5-5'),
      abortSignal: stop.signal,
      prompt: 'a',
    }),
    { message: 'the person stopped it' },
  );
  await claude.started(t.signal);

  stop.abort(new Error('the person stopped it'));

  await rejected;
  await allGone(await claude.pids(), t.signal);
});

test('the abort of the only request ends a host that ignores SIGTERM', async (t) => {
  await using claude = await standInClaude(
    `await until(() => false);`,
    stubborn,
  );
  const stop = new AbortController();
  const rejected = assert.rejects(
    generateText({
      ...settings,
      model: claudeCodeOn(claude.env)('claude-haiku-5-5'),
      abortSignal: stop.signal,
      prompt: 'a',
    }),
    { message: 'the person stopped it' },
  );
  await claude.asked('a', 1, t.signal);

  stop.abort(new Error('the person stopped it'));

  await rejected;
  await allGone(await claude.pids(), t.signal);
  assert.ok(await claude.hasLogged('SIGTERM'));
});

test('a caller ends by itself after its last request, and leaves no host, no folder and no socket', async (t) => {
  await using claude = await standInClaude(
    `const { readdirSync } = await import('node:fs');
    return answer({ rationale: String(readdirSync(process.env.TMPDIR).length), score: 1 });`,
  );

  await using caller = await startCaller(
    claude.env,
    `const { a } = await send(claudeCodeOn(process.env), ['a']);
    process.stderr.write(a.rationale);`,
  );

  assert.equal(await caller.stderr(), '1');
  assert.equal(await caller.exitCode(), 0);
  assert.deepEqual(await readdir(caller.temporary), []);
  const pids = await claude.pids();
  assert.equal(pids.length, 1);
  await allGone(pids, t.signal);
});

test('a host that ignores SIGTERM and the end of its stdin ends when its caller is killed with a request in flight', async (t) => {
  await using claude = await standInClaude(
    `if (ask.prompt === 'b') {
      isPolling = false;
      await until(() => false);
    }
    return ${yes};`,
    stubborn,
  );
  await using caller = await startCaller(
    claude.env,
    `await send(claudeCodeOn(process.env), ['a', 'b']);`,
  );
  await claude.asked('b', 1, t.signal);

  caller.kill();

  assert.equal(await caller.exitCode(), null);
  const pids = await claude.pids();
  assert.equal(pids.length, 1);
  await allGone(pids, t.signal);
  assert.ok(await claude.hasLogged('SIGTERM'));
});

test('the ready provider is callable and works in a provider registry, and starts nothing by itself', () => {
  const registry = createProviderRegistry({ claudeCode: readyClaudeCode });

  assert.deepEqual(
    [
      readyClaudeCode('claude-haiku-5-5'),
      readyClaudeCode.languageModel('claude-haiku-5-5'),
      registry.languageModel('claudeCode:claude-haiku-5-5'),
    ].map(({ provider, modelId }) => [provider, modelId]),
    Array.from({ length: 3 }, () => [
      'anthropic.claude-code',
      'claude-haiku-5-5',
    ]),
  );
});
