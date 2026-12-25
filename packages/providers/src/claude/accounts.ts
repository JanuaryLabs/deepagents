import type { WallClock } from '@zukhruf/async';
import { hash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';

import {
  type RefreshResult,
  createTokenResolver,
  retryUnauthorized,
} from '../account-tokens.ts';
import type { PostgresAccountStore } from '../postgres-account-store.ts';
import { requestSignal } from '../request-signal.ts';
import { ClaudeAuthError } from './errors.ts';
import { CLAUDE_CLIENT_ID, CLAUDE_TOKEN_URL } from './oauth.ts';
import { claudeProvider, withBearer } from './provider.ts';

const AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
const CALLBACK_URL = 'https://platform.claude.com/oauth/code/callback';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const MODELS_URL = 'https://api.anthropic.com/v1/models';
const SCOPES = ['user:profile', 'user:inference'];
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;
const PROFILE_TIMEOUT_MS = 10_000;
const EXPIRY_MARGIN_MS = 60_000;
const PROVIDER = 'claude';

const claudeUser = z.object({
  email: z.string(),
  name: z.string().optional(),
});
const claudeTokens = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
  user: claudeUser.optional(),
});
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  account: z.object({ email_address: z.string().optional() }).optional(),
});
const profileResponse = z.object({
  account: z.object({
    email: z.string(),
    display_name: z.string().optional(),
  }),
});
const pendingSignIn = z.object({
  authorizationUrl: z.string(),
  verifier: z.string(),
  message: z.string().optional(),
});
const modelsPage = z.object({
  data: z.array(z.object({ id: z.string() })),
  has_more: z.boolean(),
  last_id: z.string().nullable(),
});

export type ClaudeUser = z.infer<typeof claudeUser>;
export type ClaudeTokens = z.infer<typeof claudeTokens>;

export type ClaudeConnectionState =
  | { status: 'unauthenticated' }
  | {
      status: 'pending';
      authorizationUrl: string;
      expiresAt: string;
      message?: string;
    }
  | { status: 'connected'; user: ClaudeUser | null }
  | { status: 'error'; message: string };

export interface ClaudeAccountsOptions {
  /** Holds each owner's tokens and sign-ins, shared by every instance on the database. */
  store: PostgresAccountStore;
  /** An entry gives `globalThis`; a test gives `createClock()`. */
  clock: Pick<WallClock, 'Date'>;
  /** Receives every connection change, including a revoked refresh token. */
  onChange?: (owner: string, state: ClaudeConnectionState) => void;
}

interface PendingSignIn extends z.infer<typeof pendingSignIn> {
  state: string;
  version: bigint;
  expiresAt: number;
}

/** One call of `connect` or `complete` in this process; a sign-in can have several. */
interface SignInCall {
  kind: 'connect' | 'complete';
  owner: string;
  abort: AbortController;
  /** The state of the sign-in it works on, once it knows; `undefined` for none. */
  signIn: Promise<string | undefined>;
  /** Settles after the call's report, so after its last store call. */
  settled: Promise<unknown>;
}

/**
 * Claude Pro/Max subscriptions owned by the application rather than the local
 * Claude Code login: PKCE sign-in, refresh, and models per owner. Every
 * instance on one store's database shares the accounts: a sign-in started on
 * one host finishes on another, and one host refreshes an owner at a time.
 */
export function createClaudeAccounts(options: ClaudeAccountsOptions) {
  const { clock, store } = options;
  const parse = (value: unknown) => claudeTokens.safeParse(value).data;
  // The sign-in calls this process runs, from the call to its report, so a
  // cancel here stops each request in flight and waits for each report; a
  // cancel elsewhere makes the save fail.
  const calls = new Set<SignInCall>();
  const tokens = createTokenResolver<ClaudeTokens>({
    store,
    provider: PROVIDER,
    parse,
    isFresh: (current) =>
      current.expiresAt > clock.Date.now() + EXPIRY_MARGIN_MS,
    refresh: (current, signal) => refreshTokens(current, clock, signal),
    notConnected: () =>
      new ClaudeAuthError(
        'not-connected',
        'No Claude account is connected. Connect one before using this model.',
      ),
    revoked: () =>
      new ClaudeAuthError(
        'refresh-token-invalid',
        'The Claude connection expired or was revoked. Connect the account again.',
      ),
    conflicted: () =>
      new ClaudeAuthError(
        'refresh-failed',
        'The Claude connection changed repeatedly during refresh. Retry the request.',
      ),
    onRevoked: (owner) => publish(owner),
  });

  function authorizedFetch(owner: string): typeof globalThis.fetch {
    return async (input, init) => {
      const signal = requestSignal(input, init);
      const current = await tokens.fresh(owner, signal);
      return retryUnauthorized(
        current.accessToken,
        (token) => globalThis.fetch(input, withBearer(init, token)),
        async (rejected) =>
          (await tokens.replace(owner, rejected, signal)).accessToken,
        () =>
          new ClaudeAuthError(
            'access-token-invalid',
            'Anthropic rejected the Claude connection. Connect the account again.',
          ),
      );
    };
  }

  async function readSignIn(owner: string): Promise<PendingSignIn | undefined> {
    const stored = await store.signIn(PROVIDER, owner);
    return (
      stored && {
        ...pendingSignIn.parse(stored.pending),
        state: stored.state,
        version: stored.version,
        expiresAt: stored.expiresAt,
      }
    );
  }

  /** `signal` is that of the call that reports; its abort ends the profile read. */
  async function state(
    owner: string,
    signal?: AbortSignal,
  ): Promise<ClaudeConnectionState> {
    try {
      const signIn = await readSignIn(owner);
      if (signIn) {
        if (signIn.expiresAt > clock.Date.now()) return pending(signIn);
        const ended = await store.takeSignIn(PROVIDER, owner, signIn.state);
        // Another call ended it, and can have stored the next one.
        if (ended === undefined) return await state(owner, signal);
        // Their reports are not awaited: this read can run inside one of them.
        for (const call of await workingOn(runningFor(owner), ended)) {
          call.abort.abort();
        }
      }
      const account = await store.account(PROVIDER, owner);
      const current = parse(account.tokens);
      if (!current) return { status: 'unauthenticated' };
      if (current.user) return { status: 'connected', user: current.user };
      // Identity is display-only and fetched lazily, so a profile outage never
      // breaks a working connection; the next read retries.
      const user = await fetchProfile(current.accessToken, signal);
      if (!user) return { status: 'connected', user: null };
      const saved = await store.tryExclusive(PROVIDER, owner, (lease) =>
        lease.write({ ...current, user }, account.version),
      );
      if (saved === true) return { status: 'connected', user };
      const reread = await store.account(PROVIDER, owner);
      // Another writer holds or held the lock and nothing is saved yet; a later
      // read saves the user.
      if (reread.version === account.version) {
        return { status: 'connected', user };
      }
      const latest = parse(reread.tokens);
      return latest
        ? { status: 'connected', user: latest.user ?? null }
        : { status: 'unauthenticated' };
    } catch (error) {
      return failed(error, 'Reading the Claude connection failed.');
    }
  }

  function emit(owner: string, current: ClaudeConnectionState) {
    options.onChange?.(owner, current);
    return current;
  }

  async function publish(owner: string, signal?: AbortSignal) {
    return emit(owner, await state(owner, signal));
  }

  /** Runs `work` as a call that cancel, disconnect and connect can end, from its start. */
  async function run(
    kind: SignInCall['kind'],
    owner: string,
    work: (
      signal: AbortSignal,
      worksOn: (signIn: string | undefined) => void,
    ) => Promise<ClaudeConnectionState>,
  ) {
    const abort = new AbortController();
    const signIn = Promise.withResolvers<string | undefined>();
    const working = work(abort.signal, signIn.resolve);
    const call: SignInCall = {
      kind,
      owner,
      abort,
      signIn: signIn.promise,
      settled: Promise.allSettled([working]),
    };
    calls.add(call);
    try {
      return await working;
    } finally {
      signIn.resolve(undefined);
      calls.delete(call);
    }
  }

  function runningFor(owner: string, kind?: SignInCall['kind']) {
    return [
      ...calls
        .values()
        .filter(
          (call) =>
            call.owner === owner && (kind === undefined || call.kind === kind),
        ),
    ];
  }

  /** Those of `running` that work on sign-in `state`. */
  async function workingOn(running: SignInCall[], state: string) {
    const signIns = await Promise.all(running.map((call) => call.signIn));
    return running.filter((_call, index) => signIns[index] === state);
  }

  /** Aborts `running` and settles once each of them reported. */
  async function stop(running: SignInCall[]) {
    for (const call of running) call.abort.abort();
    await Promise.all(running.map((call) => call.settled));
  }

  /**
   * Ends the owner's stored sign-in with `end` and each call that runs now, and
   * settles once each of them reported.
   */
  async function abandon(
    owner: string,
    end: () => Promise<string | undefined>,
  ) {
    const running = runningFor(owner);
    const stopped = stop(running);
    const ended = await end();
    if (ended !== undefined) {
      // A call that started before `end` reached the store works on it too.
      const newer = runningFor(owner).filter((call) => !running.includes(call));
      await stop(await workingOn(newer, ended));
    }
    await stopped;
  }

  async function cancel(owner: string) {
    await abandon(owner, () => store.takeSignIn(PROVIDER, owner));
  }

  /** Ends sign-in `state` when it is still stored, and reports the current state. */
  async function reportAbandoned(
    owner: string,
    state: string,
    signal: AbortSignal,
  ) {
    await store.takeSignIn(PROVIDER, owner, state);
    return publish(owner, signal);
  }

  // A sign-in that ended meanwhile reports the current state instead of its
  // own, so it can never speak over or cancel a newer sign-in.
  async function keepPending(
    owner: string,
    signIn: PendingSignIn,
    message: string,
    signal: AbortSignal,
  ) {
    const shown = { ...signIn, message };
    if (
      !(await store.updateSignIn(
        PROVIDER,
        owner,
        signIn.state,
        pendingValue(shown),
      ))
    ) {
      return publish(owner, signal);
    }
    return emit(owner, pending(shown));
  }

  async function fail(
    owner: string,
    signIn: PendingSignIn,
    message: string,
    signal: AbortSignal,
  ) {
    if ((await store.takeSignIn(PROVIDER, owner, signIn.state)) === undefined) {
      return publish(owner, signal);
    }
    return emit(owner, { status: 'error', message });
  }

  async function connect(owner: string): Promise<ClaudeConnectionState> {
    // It waits only for connects older than itself, so two that overlap never
    // wait for each other.
    const older = runningFor(owner, 'connect');
    const oauthState = randomUUID().replaceAll('-', '');
    return run('connect', owner, (signal, worksOn) => {
      worksOn(oauthState);
      return begin(owner, oauthState, older, signal);
    });
  }

  async function begin(
    owner: string,
    oauthState: string,
    older: SignInCall[],
    signal: AbortSignal,
  ): Promise<ClaudeConnectionState> {
    // Before the state, so that an account connected after it has a newer one.
    const { version } = await store.account(PROVIDER, owner);
    const existing = await state(owner, signal);
    if (existing.status !== 'unauthenticated') return existing;

    const verifier = randomBytes(64).toString('base64url');
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('code', 'true');
    url.searchParams.set('client_id', CLAUDE_CLIENT_ID);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', CALLBACK_URL);
    url.searchParams.set('scope', SCOPES.join(' '));
    url.searchParams.set(
      'code_challenge',
      hash('sha256', verifier, 'base64url'),
    );
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('state', oauthState);

    await stop(older);
    await store.beginSignIn(PROVIDER, owner, {
      state: oauthState,
      pending: pendingValue({ authorizationUrl: url.href, verifier }),
      version,
      expiresAt: clock.Date.now() + SIGN_IN_TIMEOUT_MS,
    });
    // Another host can have stored its sign-in first or changed the account:
    // then this reports that.
    const current = await state(owner, signal);
    // The cancel can have looked for the sign-in before it was stored.
    if (signal.aborted) return reportAbandoned(owner, oauthState, signal);
    return emit(owner, current);
  }

  async function complete(
    owner: string,
    input: string,
  ): Promise<ClaudeConnectionState> {
    // It waits only for calls older than itself, so two that find the sign-in
    // expired never wait for each other.
    const older = runningFor(owner, 'complete');
    return run('complete', owner, async (signal, worksOn) => {
      const signIn = await readSignIn(owner);
      worksOn(signIn?.state);
      return finish(owner, input, signIn, older, signal);
    });
  }

  async function finish(
    owner: string,
    input: string,
    signIn: PendingSignIn | undefined,
    older: SignInCall[],
    signal: AbortSignal,
  ): Promise<ClaudeConnectionState> {
    if (!signIn || signIn.expiresAt <= clock.Date.now()) {
      if (signIn) {
        const ended = await store.takeSignIn(PROVIDER, owner, signIn.state);
        if (ended === undefined) return publish(owner, signal);
        await stop(await workingOn(older, ended));
      }
      return emit(owner, {
        status: 'error',
        message: 'Claude sign-in expired. Start the connection again.',
      });
    }
    const callback = parseCallback(input);
    if (callback?.state !== signIn.state) {
      return keepPending(
        owner,
        signIn,
        'That authorization code is invalid or belongs to another sign-in attempt.',
        signal,
      );
    }

    if (signIn.message !== undefined && signIn.message !== '') {
      signIn.message = undefined;
      await store.updateSignIn(
        PROVIDER,
        owner,
        signIn.state,
        pendingValue(signIn),
      );
    }
    return exchange(owner, signIn, callback, signal);
  }

  /** Anthropic's reply to the code; `undefined` when it cannot be reached or read. */
  async function sendCode(
    signIn: PendingSignIn,
    callback: { code: string; state: string },
    signal: AbortSignal,
  ) {
    try {
      const response = await globalThis.fetch(CLAUDE_TOKEN_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          code: callback.code,
          state: callback.state,
          grant_type: 'authorization_code',
          client_id: CLAUDE_CLIENT_ID,
          redirect_uri: CALLBACK_URL,
          code_verifier: signIn.verifier,
        }),
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ]),
      });
      const { ok, status } = response;
      if (ok) return { ok, status, body: await responseJson(response) };
      // Token endpoint bodies stay out of messages: they can echo credentials.
      await response.body?.cancel();
      return { ok, status, body: undefined };
    } catch {
      return undefined;
    }
  }

  async function exchange(
    owner: string,
    signIn: PendingSignIn,
    callback: { code: string; state: string },
    signal: AbortSignal,
  ): Promise<ClaudeConnectionState> {
    const reply = await sendCode(signIn, callback, signal);
    if (signal.aborted) return reportAbandoned(owner, signIn.state, signal);
    if (!reply) {
      return keepPending(
        owner,
        signIn,
        'Could not reach Anthropic to finish sign-in. Try again.',
        signal,
      );
    }
    if (!reply.ok) {
      const message = `Anthropic rejected the authorization code (${reply.status}).`;
      return reply.status === 429 || reply.status >= 500
        ? keepPending(owner, signIn, `${message} Try again.`, signal)
        : fail(owner, signIn, message, signal);
    }
    const parsed = tokenResponse.safeParse(reply.body);
    if (
      parsed.data?.refresh_token === undefined ||
      parsed.data.refresh_token === ''
    ) {
      return fail(
        owner,
        signIn,
        'Anthropic returned an invalid sign-in response.',
        signal,
      );
    }

    const email = parsed.data.account?.email_address;
    const connected: ClaudeTokens = {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token,
      expiresAt: clock.Date.now() + parsed.data.expires_in * 1000,
      ...(email !== undefined && email !== '' && { user: { email } }),
    };
    try {
      await store.finishSignIn(
        PROVIDER,
        owner,
        signIn.state,
        connected,
        clock.Date.now(),
      );
    } catch (error) {
      return fail(
        owner,
        signIn,
        failed(error, 'Saving the Claude connection failed.').message,
        signal,
      );
    }
    return publish(owner, signal);
  }

  async function disconnect(owner: string): Promise<ClaudeConnectionState> {
    await abandon(owner, () => store.disconnect(PROVIDER, owner));
    return publish(owner);
  }

  async function listModels(
    owner: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const fetch = authorizedFetch(owner);
    const ids: string[] = [];
    let after: string | undefined;
    do {
      const url = new URL(MODELS_URL);
      url.searchParams.set('limit', '1000');
      if (after !== undefined && after !== '')
        url.searchParams.set('after_id', after);
      const response = await fetch(url, {
        headers: {
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'oauth-2025-04-20',
        },
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ClaudeAuthError(
          'models-request-failed',
          `Listing Claude models failed (${response.status}).`,
        );
      }
      const page = modelsPage.safeParse(await response.json());
      if (!page.success) {
        throw new ClaudeAuthError(
          'models-request-failed',
          'Anthropic returned an invalid model list.',
        );
      }
      ids.push(...page.data.data.map((model) => model.id));
      after = page.data.has_more ? (page.data.last_id ?? undefined) : undefined;
    } while (after !== undefined && after !== '');
    return ids;
  }

  return {
    /** AI SDK models authenticated as this owner's Claude account. */
    provider: (owner: string) => claudeProvider(authorizedFetch(owner)),
    /** Model ids this owner's account can run, from Anthropic's model list. */
    listModels,
    state: (owner: string) => state(owner),
    /** Starts PKCE sign-in; open the returned `authorizationUrl` for the user. */
    connect,
    /** Finishes sign-in with the code, `code#state`, or callback URL Claude shows. */
    complete,
    /** Abandons an in-flight sign-in, for example when the owner signs out. */
    cancel,
    disconnect,
  };
}

export type ClaudeAccounts = ReturnType<typeof createClaudeAccounts>;

function pendingValue({
  authorizationUrl,
  verifier,
  message,
}: z.infer<typeof pendingSignIn>): z.infer<typeof pendingSignIn> {
  return {
    authorizationUrl,
    verifier,
    ...(message !== undefined && message !== '' && { message }),
  };
}

function pending(signIn: PendingSignIn): ClaudeConnectionState {
  return {
    status: 'pending',
    authorizationUrl: signIn.authorizationUrl,
    expiresAt: new Date(signIn.expiresAt).toISOString(),
    ...(signIn.message !== undefined &&
      signIn.message !== '' && { message: signIn.message }),
  };
}

/** The JSON body of `response`; `undefined` for a body that is not JSON. */
async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function refreshTokens(
  current: ClaudeTokens,
  clock: ClaudeAccountsOptions['clock'],
  signal: AbortSignal,
): Promise<RefreshResult<ClaudeTokens>> {
  let response: Response;
  try {
    response = await globalThis.fetch(CLAUDE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
        client_id: CLAUDE_CLIENT_ID,
      }),
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ]),
    });
  } catch {
    throw new ClaudeAuthError(
      'refresh-failed',
      'Could not reach Anthropic to refresh the Claude connection. Retry the request.',
    );
  }
  // The statuses of a refused token, as in ./local-credentials.ts: mirror a fix in both.
  if (response.status === 400 || response.status === 401) {
    await response.body?.cancel();
    return { status: 'revoked' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ClaudeAuthError(
      'refresh-failed',
      `Anthropic could not refresh the Claude connection (${response.status}). Retry the request.`,
    );
  }
  const parsed = tokenResponse.safeParse(await responseJson(response));
  if (!parsed.success) {
    throw new ClaudeAuthError(
      'invalid-token-response',
      'Anthropic returned an invalid token refresh response.',
    );
  }
  return {
    status: 'refreshed',
    tokens: {
      ...current,
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token ?? current.refreshToken,
      expiresAt: clock.Date.now() + parsed.data.expires_in * 1000,
    },
  };
}

async function fetchProfile(
  accessToken: string,
  signal: AbortSignal | undefined,
): Promise<ClaudeUser | undefined> {
  const limit = AbortSignal.timeout(PROFILE_TIMEOUT_MS);
  try {
    const response = await globalThis.fetch(PROFILE_URL, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        'cache-control': 'no-cache',
      },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const profile = profileResponse.safeParse(await response.json());
    if (!profile.success) return undefined;
    const { email, display_name: name } = profile.data.account;
    return name !== undefined && name !== '' ? { email, name } : { email };
  } catch {
    return undefined;
  }
}

function parseCallback(input: string) {
  const trimmed = input.trim();
  if (URL.canParse(trimmed)) {
    const url = new URL(trimmed);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (code !== null && code !== '' && state !== null && state !== '')
      return { code, state };
  }
  const parts = trimmed.split('#');
  const code = parts.at(0) ?? '';
  const state = parts.at(1) ?? '';
  if (parts.length === 2 && code !== '' && state !== '') return { code, state };
  const query = new URLSearchParams(trimmed);
  const queryCode = query.get('code');
  const queryState = query.get('state');
  return queryCode !== null &&
    queryCode !== '' &&
    queryState !== null &&
    queryState !== ''
    ? { code: queryCode, state: queryState }
    : undefined;
}

/**
 * The connection state of a failure: the error's own message, else `fallback`.
 * Mirror a fix in ../codex/accounts.ts.
 */
function failed(
  error: unknown,
  fallback: string,
): Extract<ClaudeConnectionState, { status: 'error' }> {
  return {
    status: 'error',
    message: Error.isError(error) ? error.message : fallback,
  };
}
