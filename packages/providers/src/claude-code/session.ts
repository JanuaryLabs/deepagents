import {
  type Clock,
  Cond,
  Future,
  IdleHandle,
  Latch,
  RefCount,
  timeout,
  untilAborted,
} from '@zukhruf/async';
import { TemporaryFiles, isErrno } from '@zukhruf/fs';
import { Command, type Process } from '@zukhruf/process';
import { randomUUID } from 'node:crypto';
import { addAbortListener, once } from 'node:events';
import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { json } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { ClaudeCodeError } from './errors.ts';

// The mod is a folder beside dist/, not a part of the bundle. The package finds
// itself by its name, so it does not matter which file of dist/ holds this code
// (ADR 0005).
const MOD = fileURLToPath(
  new URL(
    'claude-code-mod/',
    import.meta.resolve('@deepagents/providers/package.json'),
  ),
);

// With an open stdin and no prompt, the session does only what its mod does.
const SESSION = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--strict-mcp-config',
  '--no-session-persistence',
  '--plugin-dir',
  MOD,
];

// Claude Code would spend each of these in place of the plan login.
const OTHER_CREDENTIALS = {
  ANTHROPIC_API_KEY: undefined,
  ANTHROPIC_AUTH_TOKEN: undefined,
  CLAUDE_CODE_USE_BEDROCK: undefined,
  CLAUDE_CODE_USE_MANTLE: undefined,
  CLAUDE_CODE_USE_ANTHROPIC_AWS: undefined,
  CLAUDE_CODE_USE_VERTEX: undefined,
  CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: undefined,
  CLAUDE_CODE_USE_FOUNDRY: undefined,
};

// Claude Code sends the custom headers beside the login, and does not say so
// when it is asked which credential it spends. One header is on each line.
const CREDENTIAL_HEADER = /^\s*(?:authorization|x-api-key)\s*:/im;

const SILENCE_LIMIT = 60_000;
// Claude Code ends a fetch of a mod after ten minutes.
const IDLE_POLL = 300_000;

/** The answer to the control request that `accountInfo()` of the Agent SDK sends. */
const initialized = z.object({
  type: z.literal('control_response'),
  response: z.discriminatedUnion('subtype', [
    z.object({
      subtype: z.literal('success'),
      response: z.object({
        account: z.object({
          subscriptionType: z.string().optional(),
          tokenSource: z.string().optional(),
          apiKeySource: z.string().optional(),
          apiProvider: z.string().optional(),
        }),
      }),
    }),
    z.object({ subtype: z.literal('error'), error: z.string() }),
  ]),
});

// Claude Code names a subscription only for a claude.ai login that it spends,
// and names no token source for that login.
const planLogin = z.object({
  subscriptionType: z.string().min(1),
  tokenSource: z.undefined().optional(),
  apiProvider: z.literal('firstParty'),
  apiKeySource: z.literal('none').optional(),
});

type StartedClaude = Process<'pipe', 'stream', 'inherit'>;
type Call = { readonly id: string; readonly ask: unknown };

/**
 * One Claude Code session, whose mod in `claude-code-mod/` fetches each request
 * from a socket here and posts the reply back. It starts at the first request
 * and ends when the last hold on it is disposed, or with this process, also
 * when that is killed. A session that spends another credential than the plan
 * login, or that asks for no request for a minute, is ended. One that ended is
 * not started again: each later request rejects with the reason.
 */
export class ClaudeCodeSession {
  readonly #env: NodeJS.ProcessEnv;
  readonly #clock: Clock;
  readonly #resources = new AsyncDisposableStack();
  readonly #ended = new AbortController();
  readonly #needed = new Latch();
  readonly #arrived = new Cond();
  readonly #replies = new Map<string, Future<unknown>>();
  #waiting: ReadonlySet<Call> = new Set();
  // Empty until the session runs.
  #pollDeadline: Disposable = new DisposableStack();
  readonly #openPolls = new RefCount({
    ref: () => {
      this.#pollDeadline[Symbol.dispose]();
    },
    unref: () => {
      this.#expectPoll();
    },
  });
  readonly #holds = new RefCount({
    ref: () => undefined,
    unref: () => {
      void this.#end();
    },
  });
  readonly #claude = Future.run(async () => {
    await this.#needed.wait();
    try {
      await this.#start();
    } catch (error) {
      this.#ended.abort(error);
      throw error;
    }
  });

  /** `env` is the environment of the session, less every credential but the plan login. */
  constructor(env: NodeJS.ProcessEnv, clock: Clock) {
    this.#env = env;
    this.#clock = clock;
  }

  /** Whether it takes no request any more. */
  get hasEnded() {
    return this.#ended.signal.aborted;
  }

  /** Keeps the session until the disposal. The disposal of the last hold ends it. */
  hold(): Disposable {
    return this.#holds.hold();
  }

  /** What the mod replies to `ask`. The caller proves its shape. */
  async ask(ask: unknown, signal: AbortSignal | undefined): Promise<unknown> {
    const stop = AbortSignal.any(
      [this.#ended.signal, signal].filter((each) => each !== undefined),
    );
    stop.throwIfAborted();
    this.#needed.open();
    await untilAborted(this.#claude.wait(), stop);
    const call = { id: randomUUID(), ask };
    const reply = new Future<unknown>();
    this.#replies.set(call.id, reply);
    this.#waiting = new Set([...this.#waiting, call]);
    this.#arrived.broadcast();
    try {
      return await untilAborted(reply.wait(), stop);
    } finally {
      this.#withdraw(call);
      this.#replies.delete(call.id);
    }
  }

  async #end() {
    // The handles of the socket do not keep this process alive, and the folder
    // is removed after they close.
    using _work = new RefCount(new IdleHandle()).hold();
    this.#ended.abort();
    // A start under way still adds to the resources.
    this.#needed.open();
    await Promise.allSettled([this.#claude.wait()]);
    try {
      await this.#resources.disposeAsync();
    } catch (error) {
      // No caller waits for this, so a rejection would end the process.
      process.emitWarning(new SessionCleanupWarning(error));
    }
  }

  async #start() {
    this.#ended.signal.throwIfAborted();
    this.#refuseCredentialHeaders();
    const { folder, socket } = await this.#listen();
    const claude = this.#resources.use(
      await new Command('claude', SESSION, {
        cwd: folder,
        env: {
          ...this.#env,
          ...OTHER_CREDENTIALS,
          DEEPAGENTS_CLAUDE_CODE_SOCKET: socket,
        },
        clock: this.#clock,
      }).start({
        stdout: 'stream',
        stderr: 'inherit',
        signal: this.#ended.signal,
      }),
    );
    void claude.exited.then(async () => {
      // The exit can be heard before the last lines of stdout, which can say why
      // Claude Code ended. The stop waits for them, and when a child that Claude
      // Code left behind holds stdout, at most the default grace of the Command.
      const { signal, exitCode } = await claude.stop();
      this.#fail(`Claude Code ended (${String(signal ?? exitCode)})`);
    });

    this.#expectPoll();
    await this.#provePlanLogin(claude);
  }

  #refuseCredentialHeaders() {
    const headers = this.#env['ANTHROPIC_CUSTOM_HEADERS'];
    if (headers !== undefined && CREDENTIAL_HEADER.test(headers))
      throw new ClaudeCodeError(
        'no-plan-login',
        'ANTHROPIC_CUSTOM_HEADERS holds an authorization or x-api-key header, which is another credential than the plan login',
      );
  }

  /** Opens the socket that the mod asks, in a folder of its own. */
  async #listen() {
    try {
      // The folder is private to this user, so nobody else can connect. As the
      // working folder, it also keeps the settings of a project out.
      const { path: folder } = this.#resources.use(
        await new TemporaryFiles().directory('claude-code-'),
      );
      const socket = join(folder, 'socket');
      const server = createServer((request, response) => {
        if (request.method === 'GET') void this.#answerPoll(response);
        else this.#takeMessage(request, response);
      });
      server.on('connection', (connection) => {
        connection.unref();
      });
      server.listen(socket);
      await once(server, 'listening');
      // The disposal of a server that does not listen rejects.
      this.#resources.use(server);
      server.unref();
      return { folder, socket };
    } catch (error) {
      throw new ClaudeCodeError(
        'session-failed',
        `The socket for Claude Code cannot be opened: ${String(error)}`,
        { cause: error },
      );
    }
  }

  #fail(message: string) {
    this.#ended.abort(new ClaudeCodeError('session-failed', message));
  }

  async #provePlanLogin({ stdin, stdout }: StartedClaude) {
    using _limit = this.#deadline('did not say which credential it spends');
    stdin.on('error', (error) => {
      // With EPIPE the session has ended, and its exit gives the reason.
      if (!isErrno(error, 'EPIPE')) this.#ended.abort(error);
    });
    stdin.write(
      `${JSON.stringify({
        type: 'control_request',
        request_id: randomUUID(),
        request: { subtype: 'initialize' },
      })}\n`,
    );
    const { response } = await untilAborted(
      this.#initialized(stdout),
      this.#ended.signal,
    );
    if (response.subtype === 'error')
      throw new ClaudeCodeError(
        'no-plan-login',
        `Claude Code cannot say which credential it spends: ${response.error}`,
      );
    const { account } = response.response;
    if (!planLogin.safeParse(account).success)
      throw new ClaudeCodeError(
        'no-plan-login',
        `Claude Code does not spend a Claude plan login: ${JSON.stringify(account)}`,
      );
  }

  async #initialized(stdout: Readable): Promise<z.infer<typeof initialized>> {
    for await (const line of createInterface({ input: stdout })) {
      const message = initialized.safeParse(parsed(line));
      if (message.success) return message.data;
    }
    // The end of the session, or the deadline, gives the reason.
    return new Promise<never>(() => undefined);
  }

  /** Ends the session after a minute, unless it is disposed first. */
  #deadline(missed: string): Disposable {
    const limit = timeout(SILENCE_LIMIT, { clock: this.#clock });
    addAbortListener(limit.signal, () => {
      this.#fail(`Claude Code ${missed} in ${SILENCE_LIMIT / 1000} seconds`);
    });
    return limit;
  }

  #expectPoll() {
    this.#pollDeadline = this.#deadline(
      'runs, but its mod claude-code-mod asked for no request',
    );
  }

  async #answerPoll(response: ServerResponse) {
    using _open = this.#openPolls.hold();
    const closed = new AbortController();
    response.once('close', () => {
      closed.abort();
    });
    using idle = timeout(IDLE_POLL, { clock: this.#clock });
    let call: Call;
    try {
      call = await this.#next(AbortSignal.any([idle.signal, closed.signal]));
    } catch (error) {
      if (closed.signal.aborted) return;
      if (!idle.signal.aborted) throw error;
      response.writeHead(204).end();
      return;
    }
    response.write(JSON.stringify(call), (error) => {
      // The poll closed before the call was written, so no mod has the call.
      if (error && this.#replies.has(call.id)) {
        this.#waiting = new Set([call, ...this.#waiting]);
        this.#arrived.broadcast();
      }
    });
    response.end();
  }

  /** The call that waits longest, or the first one that arrives. */
  async #next(signal: AbortSignal): Promise<Call> {
    for (;;) {
      signal.throwIfAborted();
      const first = this.#waiting.values().next();
      if (first.done !== true) {
        this.#withdraw(first.value);
        return first.value;
      }
      await this.#arrived.wait({ signal });
    }
  }

  #withdraw(call: Call) {
    this.#waiting = this.#waiting.difference(new Set([call]));
  }

  /** Takes the reply to a call, or the reason why the mod gave up. */
  #takeMessage(request: IncomingMessage, response: ServerResponse) {
    request.once('end', () => {
      response.writeHead(204).end();
    });
    if (request.url === '/failed') {
      json(request).then(
        (reason) => {
          this.#fail(`The mod claude-code-mod gave up: ${String(reason)}`);
        },
        (error: unknown) => {
          this.#ended.abort(error);
        },
      );
      return;
    }
    const reply = this.#replies.get(request.url?.slice(1) ?? '');
    // The caller of an aborted request is gone.
    if (reply === undefined) request.resume();
    else
      json(request).then(
        (value) => {
          reply.resolve(value);
        },
        (error: unknown) => {
          reply.reject(error);
        },
      );
  }
}

/** One line of the stdout of Claude Code. */
function parsed(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    throw new ClaudeCodeError(
      'session-failed',
      'Claude Code wrote a line that is no JSON before it said which credential it spends',
      { cause: error },
    );
  }
}

/** A session ended, and what it leaves behind could not be removed. */
class SessionCleanupWarning extends Error {
  override readonly name = 'SessionCleanupWarning';
  readonly code = 'DEEPAGENTS_PROVIDERS_SESSION_CLEANUP_FAILED';

  constructor(failure: unknown) {
    super(
      `The cleanup of a Claude Code session failed: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
  }
}
