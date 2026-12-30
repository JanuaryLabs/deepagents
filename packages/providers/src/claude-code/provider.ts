import { sanitizeJsonSchema } from '@ai-sdk/anthropic/internal';
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
} from '@ai-sdk/provider';
import type { WallClock } from '@zukhruf/async';
import {
  APICallError,
  NoObjectGeneratedError,
  UnsupportedFunctionalityError,
  generateId,
} from 'ai';
import { asLanguageModelUsage } from 'ai/internal';
import { z } from 'zod';

import { ClaudeCodeError } from './errors.ts';
import { type ClaudeCodeLimitState, PlanLimit } from './plan-limit.ts';
import { ClaudeCodeSession } from './session.ts';

type Schema = Parameters<typeof sanitizeJsonSchema>[0];

// Every setting that `$.model.complete` applies, and each is required: a
// request with another one, or without one, is refused, not sent with a default
// of Claude Code.
const settings = z
  .strictObject({
    prompt: z.tuple([
      z.strictObject({
        role: z.literal('user'),
        content: z.tuple([
          z.strictObject({
            type: z.literal('text'),
            text: z.string(),
            providerOptions: z.undefined().optional(),
          }),
        ]),
        providerOptions: z.undefined().optional(),
      }),
    ]),
    maxOutputTokens: z.int().positive(),
    responseFormat: z.strictObject({
      type: z.literal('json'),
      schema: z.custom<Schema>(
        (value) => typeof value === 'object' && value !== null,
      ),
    }),
    providerOptions: z.strictObject({
      anthropic: z.strictObject({
        effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']),
      }),
    }),
    // The AI SDK adds these two to each request.
    toolChoice: z.strictObject({ type: z.literal('auto') }).optional(),
    headers: z.strictObject({ 'user-agent': z.string() }),
  })
  .transform(
    ({ prompt, maxOutputTokens, responseFormat, providerOptions }) => ({
      prompt: prompt[0].content[0].text,
      maxTokens: maxOutputTokens,
      effort: providerOptions.anthropic.effort,
      // As the AI SDK's own Anthropic provider sends it: the API refuses a
      // schema with a keyword that it does not take.
      schema: sanitizeJsonSchema(responseFormat.schema),
    }),
  );

const tokens = z.int().nullish();
const usage = z.object({
  input_tokens: z.int(),
  output_tokens: z.int(),
  cache_read_input_tokens: tokens,
  cache_creation_input_tokens: tokens,
});
const answered = z.object({
  isAnswered: z.literal(true),
  text: z.string(),
  isSchemaApplied: z.boolean().optional(),
  usage,
});
const emptyReply = z.object({
  isAnswered: z.literal(false),
  reason: z.literal('empty-reply'),
  usage,
});
const unanswered = z.discriminatedUnion('reason', [
  z.object({
    isAnswered: z.literal(false),
    reason: z.literal('api-error'),
    error: z.string(),
    /** The HTTP status; null when no response arrived. */
    status: z.int().nullable(),
  }),
  z.object({
    isAnswered: z.literal(false),
    reason: z.literal('refused'),
    /** Why Claude Code did not send the request. */
    error: z.string(),
  }),
  z.object({ isAnswered: z.literal(false), reason: z.literal('aborted') }),
]);
const modelReply = z.discriminatedUnion('isAnswered', [
  answered,
  z.discriminatedUnion('reason', [emptyReply, unanswered]),
]);
type Reply = z.infer<typeof modelReply>;
type PaidReply = z.infer<typeof answered> | z.infer<typeof emptyReply>;

const isLimited = (reply: Reply) =>
  !reply.isAnswered &&
  reply.reason === 'api-error' &&
  reply.error === 'rate_limit';

/**
 * The models of the Claude plan that Claude Code is signed in to: each call is
 * one `$.model.complete` of a Claude Code session, so it spends the plan's usage
 * limits and no API key. The calls that are open at the same time share one
 * session.
 *
 * A plan or rate limit is waited out, for the length of the plan's session
 * window. A fault of one request is an `APICallError`, which the AI SDK retries
 * when it can clear. A paid reply that is unfit is a `NoObjectGeneratedError`
 * with its usage, and a fault that a person must clear is a `ClaudeCodeError`.
 */
export class ClaudeCodeModels {
  readonly #env: NodeJS.ProcessEnv;
  readonly #clock: WallClock;
  readonly #limit: PlanLimit;
  // It starts at its first request.
  #session: ClaudeCodeSession;

  constructor({
    env,
    clock,
    onLimit,
  }: {
    readonly env: NodeJS.ProcessEnv;
    readonly clock: WallClock;
    readonly onLimit: ((state: ClaudeCodeLimitState) => void) | undefined;
  }) {
    this.#env = env;
    this.#clock = clock;
    this.#limit = new PlanLimit(clock, onLimit);
    this.#session = new ClaudeCodeSession(env, clock);
  }

  languageModel(modelId: string): LanguageModelV4 {
    return {
      specificationVersion: 'v4',
      // The part before the dot names the price list.
      provider: 'anthropic.claude-code',
      modelId,
      supportedUrls: {},
      doGenerate: (options) => this.#generate(modelId, options),
      doStream: () =>
        Promise.reject(
          new UnsupportedFunctionalityError({ functionality: 'streaming' }),
        ),
    };
  }

  /** The session that takes requests: the one of the open requests, or a new one. */
  #openSession() {
    if (this.#session.hasEnded)
      this.#session = new ClaudeCodeSession(this.#env, this.#clock);
    return this.#session;
  }

  async #generate(
    model: string,
    { abortSignal, ...options }: LanguageModelV4CallOptions,
  ): Promise<LanguageModelV4GenerateResult> {
    const ask = applied(options);
    // Held also over the wait for a limit, so the tries share one session. When
    // that one ends, the next try holds the session that is open then.
    using holds = new DisposableStack();
    const askSession = async () => {
      const session = this.#openSession();
      holds.use(session.hold());
      return known(await session.ask({ model, ...ask }, abortSignal));
    };
    const first = await askSession();
    const reply = isLimited(first)
      ? await this.#limit.waitOut(askSession, {
          isLimited,
          signal: abortSignal,
        })
      : first;
    if (reply.isAnswered || reply.reason === 'empty-reply')
      return this.#result(reply, model, ask.maxTokens);
    throw fault(reply);
  }

  #result(
    reply: PaidReply,
    modelId: string,
    maxTokens: number,
  ): LanguageModelV4GenerateResult {
    const {
      input_tokens: noCache,
      output_tokens: output,
      cache_read_input_tokens,
      cache_creation_input_tokens,
    } = reply.usage;
    const cacheRead = cache_read_input_tokens ?? 0;
    const cacheWrite = cache_creation_input_tokens ?? 0;
    const usage: LanguageModelV4GenerateResult['usage'] = {
      inputTokens: {
        total: noCache + cacheRead + cacheWrite,
        noCache,
        cacheRead,
        cacheWrite,
      },
      outputTokens: { total: output, text: undefined, reasoning: undefined },
    };
    const text = reply.isAnswered ? reply.text : '';
    const unfit = (message: string, finishReason: 'stop' | 'length') =>
      new NoObjectGeneratedError({
        message: `Claude Code: ${message}`,
        text,
        response: {
          id: generateId(),
          timestamp: new Date(this.#clock.Date.now()),
          modelId,
        },
        usage: asLanguageModelUsage(usage),
        finishReason,
      });
    // Claude Code sends a higher cap than the one it is asked for, and does not
    // say whether the cap cut the reply. So the cap is held here.
    if (output >= maxTokens)
      throw unfit(
        `the reply has ${output} tokens and the cap is ${maxTokens}`,
        'length',
      );
    if (!reply.isAnswered) throw unfit('the reply has no text', 'stop');
    if (reply.isSchemaApplied !== true)
      throw unfit('the schema was not applied', 'stop');
    return {
      content: [{ type: 'text', text }],
      finishReason: { unified: 'stop', raw: undefined },
      usage,
      warnings: [],
    };
  }
}

/** The settings of a request, when Claude Code applies every one of them. */
function applied(options: Omit<LanguageModelV4CallOptions, 'abortSignal'>) {
  const { success, data, error } = settings.safeParse(
    Object.fromEntries(
      Object.entries<unknown>(options).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  );
  if (success) return data;
  throw new UnsupportedFunctionalityError({
    functionality: error.issues
      .flatMap((issue) =>
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((key) => [...issue.path, key].join('.'))
          : issue.path.join('.'),
      )
      .join(', '),
    message: `Claude Code takes one user text, a JSON schema, a token cap and an effort, and nothing else:\n${z.prettifyError(error)}`,
  });
}

/** The reply, when it has a shape that this provider knows. */
function known(reply: unknown): Reply {
  const { success, data, error } = modelReply.safeParse(reply);
  if (success) return data;
  throw new ClaudeCodeError(
    'request-failed',
    `Claude Code gave a reply that is not known here:\n${z.prettifyError(error)}`,
    { cause: error },
  );
}

/** The error of a call that gave no reply. */
function fault(reply: z.infer<typeof unanswered>): Error {
  switch (reply.reason) {
    case 'aborted':
      return callError('no reply in ten minutes', { isRetryable: true });
    case 'refused':
      return callError(reply.error, { isRetryable: false });
    case 'api-error': {
      const { error: kind, status } = reply;
      const statusCode = status ?? undefined;
      const message = status === null ? kind : `${kind} (HTTP ${status})`;
      switch (kind) {
        case 'overloaded':
        case 'server_error':
          return callError(message, { statusCode, isRetryable: true });
        case 'invalid_request':
        case 'model_not_found':
        case 'max_output_tokens':
          return callError(message, { statusCode, isRetryable: false });
        case 'unknown':
          // No response arrived: a dropped connection.
          if (status === null)
            return callError('no response arrived', { isRetryable: true });
      }
      return new ClaudeCodeError(
        'request-failed',
        `Claude Code cannot answer: ${message}`,
      );
    }
  }
}

const callError = (
  message: string,
  fault: { readonly statusCode?: number; readonly isRetryable: boolean },
) =>
  new APICallError({
    message: `Claude Code: ${message}`,
    url: 'claude-code:$.model.complete',
    requestBodyValues: {},
    ...fault,
  });
