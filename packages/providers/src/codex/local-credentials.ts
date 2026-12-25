import { parse } from '@iarna/toml';
import {
  type CodexAuth,
  deriveAccountId,
  ensureFreshTokens,
  getTokenExpiry,
  isAccessTokenExpired,
  isRefreshTokenInvalid,
  resolveConfig,
} from '@opencoredev/loginwithchatgpt-core';
import { Mutex } from '@zukhruf/mutex';
import { SqliteStore } from '@zukhruf/mutex/sqlite';
import { writeFile as atomicWriteFile } from 'atomically';
import { hash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';

import { CodexAuthError } from './errors.ts';

const nativeLogin = z.looseObject({
  auth_mode: z.literal('chatgpt'),
  tokens: z.looseObject({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    id_token: z.string().optional(),
    account_id: z.string().optional(),
  }),
});
const storageMode = z.enum(['file', 'keyring', 'auto', 'ephemeral']);
const nativeConfig = z.looseObject({
  cli_auth_credentials_store: storageMode.default('file'),
});

type CredentialStore = {
  read(): Promise<string | undefined>;
  write(value: string): Promise<void>;
};

/** Reads Codex's native store without running the Codex agent. */
export async function getLocalCodexAuth(
  signal?: AbortSignal,
): Promise<CodexAuth> {
  signal?.throwIfAborted();
  const home = await realpath(
    resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex')),
  ).catch((error: unknown) => {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
      throw notConnected();
    throw error;
  });
  const initial = await snapshot(home);
  if (!isAccessTokenExpired(initial.tokens)) return auth(initial.tokens);

  // Coordinate refreshes across provider instances and worker processes.
  // The waits of the lock store run on the real clock: the providers of this
  // package are the only callers, and no caller has another clock to give.
  const mutex = new Mutex(
    new SqliteStore(join(home, '.deepagents-locks'), { clock: globalThis }),
  );
  return mutex.acquire(
    'chatgpt',
    async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        const current = await snapshot(home);
        if (!isAccessTokenExpired(current.tokens)) return auth(current.tokens);
        const config = resolveConfig({
          fetch: (input, init) =>
            globalThis.fetch(input, {
              ...init,
              // Not the request's signal: the server rotates the refresh token on
              // use, so a request aborted before the save would lose the login.
              // Mirror a fix in ../claude/local-credentials.ts.
              signal: AbortSignal.timeout(30_000),
            }),
        });
        let fresh;
        try {
          fresh = await ensureFreshTokens(config, current.tokens);
        } catch (error) {
          signal?.throwIfAborted();
          if ((await current.store.read()) !== current.raw) continue;
          // Do not leak token endpoint response bodies through errors or logs.
          // refreshTokens of ./accounts.ts splits the failures the same way: mirror a fix in both.
          throw isRefreshTokenInvalid(error)
            ? new CodexAuthError(
                'refresh-token-invalid',
                'The local ChatGPT login expired or was revoked. Run `codex login` again.',
              )
            : new CodexAuthError(
                'refresh-failed',
                'Could not refresh the local ChatGPT login. Retry the request; if it fails again, run `codex login`.',
              );
        }
        // ponytail: the Codex CLI does not share this lock. Detect completed
        // login changes; a single credential owner is needed to eliminate CLI refresh races.
        if ((await current.store.read()) !== current.raw) continue;
        await current.store.write(
          JSON.stringify(
            {
              ...current.value,
              last_refresh: new Date().toISOString(),
              tokens: {
                ...current.value.tokens,
                access_token: fresh.accessToken,
                refresh_token: fresh.refreshToken,
                id_token: fresh.idToken ?? current.value.tokens.id_token,
                account_id: fresh.accountId ?? current.tokens.accountId,
              },
            },
            null,
            2,
          ) + '\n',
        );
        return auth({
          ...fresh,
          accountId: fresh.accountId ?? current.tokens.accountId,
        });
      }
      signal?.throwIfAborted();
      throw new CodexAuthError(
        'refresh-failed',
        'The local Codex login changed repeatedly during refresh. Retry the request.',
      );
    },
    { signal },
  );
}

function notConnected() {
  return new CodexAuthError(
    'not-connected',
    'No usable local ChatGPT login. Run `codex login` on this machine.',
  );
}

function auth(tokens: { accessToken: string; accountId: string }): CodexAuth {
  return { accessToken: tokens.accessToken, accountId: tokens.accountId };
}

async function snapshot(home: string) {
  const store = await credentialStore(home);
  const raw = await store.read();
  let json: unknown;
  try {
    json = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    throw notConnected();
  }
  const parsed = nativeLogin.safeParse(json);
  if (!parsed.success) throw notConnected();
  const value = parsed.data;
  const expiresAt = getTokenExpiry(value.tokens.access_token);
  const accountId = [
    value.tokens.account_id,
    deriveAccountId(value.tokens.id_token),
    deriveAccountId(value.tokens.access_token),
  ].find((id) => id !== undefined && id !== '');
  if (
    expiresAt === undefined ||
    !Number.isFinite(expiresAt) ||
    accountId === undefined
  )
    throw notConnected();
  return {
    store,
    raw,
    value,
    tokens: {
      accessToken: value.tokens.access_token,
      refreshToken: value.tokens.refresh_token,
      idToken: value.tokens.id_token,
      accountId,
      expiresAt,
    },
  };
}

async function credentialStore(home: string): Promise<CredentialStore> {
  const configuration = await readOptionalFile(join(home, 'config.toml'));
  let mode: z.infer<typeof storageMode>;
  try {
    mode =
      configuration !== undefined && configuration !== ''
        ? nativeConfig.parse(parse(configuration)).cli_auth_credentials_store
        : 'file';
  } catch {
    throw new CodexAuthError(
      'not-connected',
      'Cannot read cli_auth_credentials_store from the local Codex config.toml.',
    );
  }
  if (mode === 'ephemeral') {
    throw new CodexAuthError(
      'not-connected',
      'Codex uses ephemeral credentials, which cannot be shared. Run `codex login` with a persistent credential store.',
    );
  }
  const authPath = join(home, 'auth.json');
  const file: CredentialStore = {
    read: () => readOptionalFile(authPath),
    write: (value) => atomicWriteFile(authPath, value, { mode: 0o600 }),
  };
  if (mode === 'file') return file;

  const { Entry } = await import('@zukhruf/keyring');
  const entry = new Entry(
    'Codex Auth',
    `cli|${hash('sha256', home).slice(0, 16)}`,
  );
  const keyring: CredentialStore = {
    read: () => entry.getPassword(),
    write: (value) => entry.setPassword(value),
  };
  if (mode === 'keyring') return keyring;
  return (await keyring.read()) === undefined ? file : keyring;
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch((error: unknown) => {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw error;
  });
}
