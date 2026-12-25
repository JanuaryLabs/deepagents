import { Mutex } from '@zukhruf/mutex';
import { SqliteStore } from '@zukhruf/mutex/sqlite';
import { writeFile as atomicWriteFile } from 'atomically';
import { hash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

import { ClaudeAuthError } from './errors.ts';
import { CLAUDE_CLIENT_ID, CLAUDE_TOKEN_URL } from './oauth.ts';

const nativeLogin = z.looseObject({
  claudeAiOauth: z.looseObject({
    accessToken: z.string().min(1),
    refreshToken: z.string().min(1),
    expiresAt: z.number().positive(),
    scopes: z
      .array(z.string())
      .refine((scopes) => scopes.includes('user:inference')),
  }),
});
const tokenResponse = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
});

/** Reads Claude Code's native store without running the Claude agent. */
export async function getLocalClaudeAuth(
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  // Claude Code reads its long-lived `claude setup-token` token first and
  // treats an empty value as unset. The token has no refresh token.
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (token !== undefined && token !== '') return token;
  const configured = configuredFolder(env);
  const directory = (
    configured !== undefined && configured !== ''
      ? configured
      : join(homedir(), '.claude')
  ).normalize('NFC');
  const home = await realpath(directory).catch((error: unknown) => {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
      throw notConnected();
    throw error;
  });
  const initial = await snapshot(home, env);
  if (initial.value.claudeAiOauth.expiresAt > Date.now() + 60_000)
    return initial.value.claudeAiOauth.accessToken;

  // The waits of the lock store run on the real clock: the providers of this
  // package are the only callers, and no caller has another clock to give.
  const mutex = new Mutex(
    new SqliteStore(join(home, '.deepagents-locks'), { clock: globalThis }),
  );
  return mutex.acquire(
    'claude',
    async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        const current = await snapshot(home, env);
        const tokens = current.value.claudeAiOauth;
        if (tokens.expiresAt > Date.now() + 60_000) return tokens.accessToken;
        let fresh;
        try {
          const response = await globalThis.fetch(CLAUDE_TOKEN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              grant_type: 'refresh_token',
              refresh_token: tokens.refreshToken,
              client_id: CLAUDE_CLIENT_ID,
              scope: tokens.scopes.join(' '),
            }),
            // Not the request's signal: the server rotates the refresh token on
            // use, so a request aborted before the save would lose the login.
            // Mirror a fix in ../codex/local-credentials.ts.
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            await response.body?.cancel();
            // The statuses of a refused token, as in refreshTokens of
            // ./accounts.ts: mirror a fix in both.
            throw response.status === 400 || response.status === 401
              ? new ClaudeAuthError(
                  'refresh-token-invalid',
                  'The local Claude login expired or was revoked. Run `claude auth login` again.',
                )
              : new ClaudeAuthError(
                  'refresh-failed',
                  `Anthropic could not refresh the local Claude login (${response.status}). Retry the request.`,
                );
          }
          fresh = tokenResponse.parse(await response.json());
        } catch (error) {
          signal?.throwIfAborted();
          if ((await current.store.read()) !== current.raw) continue;
          if (error instanceof ClaudeAuthError) throw error;
          throw error instanceof SyntaxError || error instanceof z.ZodError
            ? new ClaudeAuthError(
                'invalid-token-response',
                'Anthropic returned an invalid token refresh response. Try again later.',
              )
            : new ClaudeAuthError(
                'refresh-failed',
                'Could not reach Anthropic to refresh the local Claude login. Retry the request.',
              );
        }
        // ponytail: the Claude CLI does not share this lock. Detect completed
        // login changes; a single credential owner is needed to eliminate CLI refresh races.
        if ((await current.store.read()) !== current.raw) continue;
        const value = {
          ...current.value,
          claudeAiOauth: {
            ...tokens,
            accessToken: fresh.access_token,
            refreshToken: fresh.refresh_token ?? tokens.refreshToken,
            expiresAt: Date.now() + fresh.expires_in * 1000,
            scopes: fresh.scope?.split(' ') ?? tokens.scopes,
          },
        };
        await current.store.write(JSON.stringify(value, null, 2) + '\n');
        // Only after the save: the server has already replaced the old refresh
        // token, so a login that fails this check must still be saved.
        const saved = nativeLogin.safeParse(value);
        if (saved.success) return saved.data.claudeAiOauth.accessToken;
        signal?.throwIfAborted();
        throw notConnected();
      }
      signal?.throwIfAborted();
      throw new ClaudeAuthError(
        'refresh-failed',
        'The local Claude login changed repeatedly during refresh. Retry the request.',
      );
    },
    { signal },
  );
}

function notConnected() {
  return new ClaudeAuthError(
    'not-connected',
    'No usable local Claude login. Run `claude auth login` on this machine.',
  );
}

async function snapshot(home: string, env: NodeJS.ProcessEnv) {
  const store = await credentialStore(home, env);
  const raw = await store.read();
  try {
    return { store, raw, value: nativeLogin.parse(JSON.parse(raw ?? 'null')) };
  } catch {
    throw notConnected();
  }
}

async function credentialStore(home: string, env: NodeJS.ProcessEnv) {
  if (process.platform === 'darwin') {
    const { Entry } = await import('@zukhruf/keyring');
    const entry = new Entry(claudeCodeService(env), claudeCodeAccount(env));
    const keychain = {
      read: () => entry.getPassword(),
      write: (value: string) => entry.setPassword(value),
    };
    if ((await keychain.read()) !== undefined) return keychain;
  }
  const path = join(home, '.credentials.json');
  return {
    read: () =>
      readFile(path, 'utf8').catch((error: unknown) => {
        if (Error.isError(error) && 'code' in error && error.code === 'ENOENT')
          return undefined;
        throw error;
      }),
    write: (value: string) => atomicWriteFile(path, value, { mode: 0o600 }),
  };
}

// Claude Code 2.1.332's rule for where it keeps its login. agent-plugin's
// tools/claude-pool/token-store.ts (nativeLogin) holds the same rule: mirror
// each fix in both (agent-plugin docs/copied-code.md C12).

/** The folder that CLAUDE_SECURESTORAGE_CONFIG_DIR, else CLAUDE_CONFIG_DIR, names. */
function configuredFolder(env: NodeJS.ProcessEnv) {
  return env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR;
}

/** A named folder, even the default path, adds the first 8 hex digits of its sha256; an empty one adds none. */
function claudeCodeService(env: NodeJS.ProcessEnv) {
  const configured = configuredFolder(env);
  return configured !== undefined && configured !== ''
    ? `Claude Code-credentials-${hash('sha256', configured.normalize('NFC')).slice(0, 8)}`
    : 'Claude Code-credentials';
}

/** $USER, else the OS user name, or claude-code-user when it holds a character outside [A-Za-z0-9._-]. */
function claudeCodeAccount(env: NodeJS.ProcessEnv) {
  const user =
    env.USER !== undefined && env.USER !== '' ? env.USER : userInfo().username;
  return /^[\w.-]+$/.test(user) ? user : 'claude-code-user';
}
