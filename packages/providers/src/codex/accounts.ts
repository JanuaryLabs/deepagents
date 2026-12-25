import {
  type ChatGPTTokens,
  type ChatGPTUser,
  type CodexAuth,
  type DeviceCode,
  type ResolvedConfig,
  createCodexFetch,
  deriveAccountId,
  ensureFreshTokens,
  extractCodexModelSlugs,
  isAccessTokenExpired,
  isRefreshTokenInvalid,
  parseUser,
  requestDeviceCode,
  resolveConfig,
  waitForDeviceTokens,
} from '@opencoredev/loginwithchatgpt-core';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

import {
  type RefreshResult,
  createTokenResolver,
  retryUnauthorized,
} from '../account-tokens.ts';
import type { PostgresAccountStore } from '../postgres-account-store.ts';
import { requestSignal } from '../request-signal.ts';
import { CodexAuthError } from './errors.ts';
import { codexProvider } from './provider.ts';

const REQUEST_TIMEOUT_MS = 30_000;
const PROVIDER = 'codex';

const chatgptTokens = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  idToken: z.string().optional(),
  accountId: z.string().optional(),
  expiresAt: z.number().optional(),
});

const pendingSignIn = z.object({
  userCode: z.string(),
  verificationUrl: z.string(),
  expiresAt: z.string(),
});

export type CodexConnectionState =
  | { status: 'unauthenticated' }
  | {
      status: 'pending';
      userCode: string;
      verificationUrl: string;
      expiresAt: string;
    }
  | { status: 'connected'; user: ChatGPTUser | null }
  | { status: 'error'; message: string };

export interface CodexAccountsOptions {
  /** Holds each owner's tokens and sign-ins, shared by every instance on the database. */
  store: PostgresAccountStore;
  /** Receives every connection change, including device sign-in completion. */
  onChange?: (owner: string, state: CodexConnectionState) => void;
}

type PendingSignIn = z.infer<typeof pendingSignIn>;

/** A device sign-in that this process starts or polls. */
interface SignInAttempt {
  owner: string;
  abort: AbortController;
  /** Settles after the sign-in's report, so after its last store call. */
  settled: Promise<void>;
}

/**
 * ChatGPT subscriptions owned by the application rather than the local Codex
 * login: device sign-in, refresh, and models per owner. Every instance on one
 * store's database shares the accounts: each sees a sign-in another started,
 * and one host refreshes an owner at a time. The device poll runs in the
 * process that started the sign-in.
 */
export function createCodexAccounts(options: CodexAccountsOptions) {
  const { store } = options;
  const parse = (value: unknown) => chatgptTokens.safeParse(value).data;
  // The device sign-ins this process runs, by sign-in state, from the call of
  // connect to the last report, so a cancel here stops the request in flight
  // and waits for the report; a cancel elsewhere makes its save fail.
  const attempts = new Map<string, SignInAttempt>();
  const tokens = createTokenResolver<ChatGPTTokens>({
    store,
    provider: PROVIDER,
    parse,
    isFresh: (current) => !isAccessTokenExpired(current),
    refresh: refreshTokens,
    notConnected: () =>
      new CodexAuthError(
        'not-connected',
        'No ChatGPT account is connected. Connect one before using this model.',
      ),
    revoked: () =>
      new CodexAuthError(
        'refresh-token-invalid',
        'The ChatGPT connection expired or was revoked. Connect the account again.',
      ),
    conflicted: () =>
      new CodexAuthError(
        'refresh-failed',
        'The ChatGPT connection changed repeatedly during refresh. Retry the request.',
      ),
    onRevoked: publish,
  });

  function authorizedFetch(owner: string): typeof globalThis.fetch {
    return async (input, init) => {
      const signal = requestSignal(input, init);
      const config = resolveConfig();
      return retryUnauthorized(
        codexAuth(await tokens.fresh(owner, signal)),
        (auth) =>
          createCodexFetch({ config, getAuth: () => auth })(input, init),
        async (rejected) =>
          codexAuth(await tokens.replace(owner, rejected.accessToken, signal)),
        () =>
          new CodexAuthError(
            'access-token-invalid',
            'OpenAI rejected the ChatGPT connection. Connect the account again.',
          ),
      );
    };
  }

  async function state(owner: string): Promise<CodexConnectionState> {
    try {
      const signIn = await store.signIn(PROVIDER, owner);
      if (signIn && signIn.expiresAt > Date.now()) {
        return pending(pendingSignIn.parse(signIn.pending));
      }
      const current = parse((await store.account(PROVIDER, owner)).tokens);
      if (!current) return { status: 'unauthenticated' };
      return { status: 'connected', user: parseUser(current.idToken) ?? null };
    } catch (error) {
      return failed(error, 'Reading the ChatGPT connection failed.');
    }
  }

  function emit(owner: string, current: CodexConnectionState) {
    options.onChange?.(owner, current);
    return current;
  }

  async function publish(owner: string) {
    return emit(owner, await state(owner));
  }

  function runningFor(owner: string) {
    return [...attempts.values().filter((attempt) => attempt.owner === owner)];
  }

  /** Aborts `running` and settles once each of them reported. */
  async function stop(running: SignInAttempt[]) {
    for (const attempt of running) attempt.abort.abort();
    await Promise.all(running.map((attempt) => attempt.settled));
  }

  /**
   * Ends the owner's stored sign-in with `end` and each one that runs now, and
   * settles once each of them reported.
   */
  async function abandon(
    owner: string,
    end: () => Promise<string | undefined>,
  ) {
    const stopped = stop(runningFor(owner));
    const ended = await end();
    // A sign-in that started before `end` reached the store can be the ended one.
    const newer = ended === undefined ? undefined : attempts.get(ended);
    if (newer) await stop([newer]);
    await stopped;
  }

  async function cancel(owner: string) {
    await abandon(owner, () => store.takeSignIn(PROVIDER, owner));
  }

  async function waitForSignIn(
    owner: string,
    state: string,
    signal: AbortSignal,
    config: ResolvedConfig,
    device: DeviceCode,
  ) {
    // Every sign-in ends with a report. One abandoned by cancel or disconnect
    // reports the current state and never saves its tokens: its save ends the
    // stored sign-in in the same statement, so a sign-in already ended saves
    // nothing.
    try {
      const fresh = await waitForDeviceTokens(config, device, { signal });
      signal.throwIfAborted();
      await store.finishSignIn(PROVIDER, owner, state, fresh, Date.now());
    } catch (error) {
      const failure = await endSignIn(owner, state, signal, error);
      if (failure) {
        emit(owner, failure);
        return;
      }
    }
    await publish(owner);
  }

  /** The error to report when sign-in `state` is still the owner's and not abandoned, once. */
  async function endSignIn(
    owner: string,
    state: string,
    signal: AbortSignal,
    error: unknown,
  ): Promise<CodexConnectionState | undefined> {
    try {
      const ended = await store.takeSignIn(PROVIDER, owner, state);
      if (ended === undefined || signal.aborted) return undefined;
    } catch (storeError) {
      // Nothing can end the sign-in, so its report is the store's failure.
      return failed(storeError, 'Ending the ChatGPT sign-in failed.');
    }
    return failed(error, 'ChatGPT sign-in failed.');
  }

  /**
   * Starts device sign-in and resolves with the pending code; open
   * `verificationUrl` for the user. Completion arrives through `onChange`.
   */
  async function connect(owner: string): Promise<CodexConnectionState> {
    // It waits only for sign-ins older than itself, so two that overlap never
    // wait for each other.
    const older = runningFor(owner);
    const attempt = randomUUID();
    const abort = new AbortController();
    const reported: PromiseWithResolvers<void> = Promise.withResolvers();
    attempts.set(attempt, { owner, abort, settled: reported.promise });
    const settle = () => {
      attempts.delete(attempt);
      reported.resolve();
    };
    let polling: Promise<void> | undefined;
    try {
      // Before the state, so that an account connected after it has a newer one.
      const { version } = await store.account(PROVIDER, owner);
      const existing = await state(owner);
      if (existing.status !== 'unauthenticated') return existing;

      // The library sends the device code request, the polls and the code
      // exchange without a signal. This fetch gives each the sign-in's, so a
      // cancel also stops the request in flight.
      const config = resolveConfig({
        fetch: (input, init) => {
          const signal = requestSignal(input, init);
          return globalThis.fetch(input, {
            ...init,
            signal: signal
              ? AbortSignal.any([signal, abort.signal])
              : abort.signal,
          });
        },
      });
      let device: DeviceCode;
      try {
        device = await requestDeviceCode(config);
      } catch (error) {
        if (abort.signal.aborted) return await publish(owner);
        return emit(owner, failed(error, 'ChatGPT sign-in failed.'));
      }

      await stop(older);
      const stored = await store.signIn(PROVIDER, owner);
      if (stored && stored.expiresAt <= Date.now()) {
        await store.takeSignIn(PROVIDER, owner, stored.state);
      }
      const signIn: PendingSignIn = {
        userCode: device.userCode,
        verificationUrl: device.verificationUrl,
        expiresAt: new Date(device.expiresAt).toISOString(),
      };
      await store.beginSignIn(PROVIDER, owner, {
        state: attempt,
        pending: signIn,
        version,
        expiresAt: new Date(device.expiresAt).getTime(),
      });
      const kept = await store.signIn(PROVIDER, owner);
      if (abort.signal.aborted) {
        // The cancel can have looked for the sign-in before it was stored.
        await store.takeSignIn(PROVIDER, owner, attempt);
        return await publish(owner);
      }
      // Another host stored its sign-in first or changed the account, so this
      // one's code is not used.
      if (kept?.state !== attempt) return await publish(owner);
      const current = emit(owner, pending(signIn));
      polling = waitForSignIn(owner, attempt, abort.signal, config, device);
      return current;
    } finally {
      if (polling) void polling.finally(settle);
      else settle();
    }
  }

  async function disconnect(owner: string): Promise<CodexConnectionState> {
    await abandon(owner, () => store.disconnect(PROVIDER, owner));
    return publish(owner);
  }

  async function listModels(
    owner: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const response = await authorizedFetch(owner)(
      `${resolveConfig().codexBaseUrl}/models`,
      { method: 'GET', headers: { accept: 'application/json' }, signal },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new CodexAuthError(
        'models-request-failed',
        `Listing ChatGPT models failed (${response.status}).`,
      );
    }
    return extractCodexModelSlugs(await response.json());
  }

  return {
    /** AI SDK models authenticated as this owner's ChatGPT account. */
    provider: (owner: string) => codexProvider(authorizedFetch(owner)),
    /** Model slugs this owner's account can run. */
    listModels,
    state,
    connect,
    /** Abandons an in-flight sign-in, for example when the owner signs out. */
    cancel,
    disconnect,
  };
}

export type CodexAccounts = ReturnType<typeof createCodexAccounts>;

function pending(signIn: PendingSignIn): CodexConnectionState {
  return {
    status: 'pending',
    userCode: signIn.userCode,
    verificationUrl: signIn.verificationUrl,
    expiresAt: signIn.expiresAt,
  };
}

function codexAuth(tokens: ChatGPTTokens): CodexAuth {
  const accountId =
    tokens.accountId ??
    deriveAccountId(tokens.idToken) ??
    deriveAccountId(tokens.accessToken);
  if (accountId === undefined || accountId === '') {
    throw new CodexAuthError(
      'missing-account-id',
      'The ChatGPT connection has no account identifier. Connect the account again.',
    );
  }
  return { accessToken: tokens.accessToken, accountId };
}

async function refreshTokens(
  current: ChatGPTTokens,
  signal: AbortSignal,
): Promise<RefreshResult<ChatGPTTokens>> {
  const config = resolveConfig({
    fetch: (input, init) =>
      globalThis.fetch(input, {
        ...init,
        signal: AbortSignal.any([
          signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ]),
      }),
  });
  try {
    return {
      status: 'refreshed',
      tokens: await ensureFreshTokens(config, current, { force: true }),
    };
  } catch (error) {
    // ./local-credentials.ts splits the failures the same way: mirror a fix in both.
    if (isRefreshTokenInvalid(error)) return { status: 'revoked' };
    // The library keeps token endpoint bodies on the error; never forward them.
    throw new CodexAuthError(
      'refresh-failed',
      'Could not refresh the ChatGPT connection. Retry the request.',
    );
  }
}

/**
 * The connection state of a failure: the error's own message, else `fallback`.
 * Mirror a fix in ../claude/accounts.ts.
 */
function failed(
  error: unknown,
  fallback: string,
): Extract<CodexConnectionState, { status: 'error' }> {
  return {
    status: 'error',
    message: Error.isError(error) ? error.message : fallback,
  };
}
