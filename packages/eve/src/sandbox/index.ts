import type { SandboxEnvironment, SandboxSession } from 'eve/sandbox';
import {
  SANDBOX_AGENT_ENV,
  type SandboxConnection,
  type SandboxSessionContext,
  SandboxSessionGoneError,
  type WithPrepareOption,
  defineSandboxProvider,
} from 'eve/sandbox/provider';

import {
  type ChatSandbox,
  SandboxNotFoundError,
  type StoppableSandboxEnvironment,
} from '@deepagents/sandbox';

export interface DeepagentsSandboxOptions {
  /** Where every session's sandbox lives. Its namespace and the session id name the sandbox. */
  readonly environment: StoppableSandboxEnvironment;
}

export interface DeepagentsProfileSandboxOptions {
  /**
   * Where the sessions of each profile live, by profile name, as an agent
   * declaration of the old engine named its own sandbox. Each environment's
   * namespace and the session id name the sandbox.
   */
  readonly environments: Readonly<Record<string, StoppableSandboxEnvironment>>;
}

/** What a selector opens a profile environment's sandbox with: the session's profile. */
export interface DeepagentsSandboxProfile {
  readonly profile: string;
}

/**
 * What eve saves with the session, so `resume` reaches the chat as its owner,
 * in the environment of the profile it was opened for.
 */
type ChatState = {
  readonly chatId: string;
  readonly userId: string;
  /** The profile the session was opened for; only a profile environment's sessions have one. */
  readonly profile?: string;
};

/**
 * The session's chat: its id names the sandbox, and the person who started the
 * session owns it. A session no person started has no owner (Open R5).
 */
function chatOf(ctx: SandboxSessionContext): ChatState {
  const owner = ctx.session.auth.initiator;
  if (owner === null) {
    throw new Error(
      `eve session "${ctx.session.id}" has no initiator, and a @deepagents/sandbox chat needs its owner as userId.`,
    );
  }
  return { chatId: ctx.session.id, userId: owner.principalId };
}

function connect(
  environment: StoppableSandboxEnvironment,
  chat: ChatState,
  sandbox: ChatSandbox,
): SandboxConnection {
  return {
    workspaceRoot: sandbox.defaultWorkingDirectory,
    spawn: async ({ signal, stdin, command, env, workingDirectory }) =>
      sandbox.spawn({
        command,
        workingDirectory,
        env: { ...SANDBOX_AGENT_ENV, ...env },
        abortSignal: signal,
        stdin,
      }),
    readFile: async ({ signal, path }) =>
      sandbox.readFile({ path, abortSignal: signal }),
    async writeFiles({ signal, files }) {
      for (const { path, content } of files) {
        await sandbox.writeBinaryFile({ path, content, abortSignal: signal });
      }
    },
    async removePath({ signal, force, path, recursive }) {
      const flags = `${recursive ? 'r' : ''}${force ? 'f' : ''}`;
      const { exitCode, stderr } = await sandbox.run({
        command: `rm ${flags ? `-${flags} ` : ''}-- "$EVE_REMOVE_PATH"`,
        env: { EVE_REMOVE_PATH: path },
        abortSignal: signal,
      });
      if (exitCode !== 0) {
        throw new Error(`Cannot remove "${path}": ${stderr.trim()}`);
      }
    },
    stop: () => environment.stop(chat),
    close: () => sandbox.close(),
  };
}

/** Where a provider environment's sessions live. */
interface Placement {
  /** A new session's state, from what its selector opened it with. */
  state(
    ctx: SandboxSessionContext,
    options: Readonly<DeepagentsSandboxProfile> | undefined,
  ): ChatState;
  /** The environment of the session this state belongs to; `undefined` when none holds it any more. */
  environment(state: ChatState): StoppableSandboxEnvironment | undefined;
  /** Every environment, for a session eve saved no state of. */
  readonly environments: readonly StoppableSandboxEnvironment[];
}

/** Every session in one environment. */
class OnePlacement implements Placement {
  readonly environments: readonly StoppableSandboxEnvironment[];
  constructor(environment: StoppableSandboxEnvironment) {
    this.environments = [environment];
  }
  state(ctx: SandboxSessionContext): ChatState {
    return chatOf(ctx);
  }
  environment(): StoppableSandboxEnvironment | undefined {
    return this.environments[0];
  }
}

/** Each session in the environment of the profile its selector names. */
class ProfilePlacement implements Placement {
  readonly #byProfile: ReadonlyMap<string, StoppableSandboxEnvironment>;
  readonly environments: readonly StoppableSandboxEnvironment[];
  constructor(environments: DeepagentsProfileSandboxOptions['environments']) {
    this.#byProfile = new Map(Object.entries(environments));
    if (this.#byProfile.size === 0) {
      throw new TypeError(
        'DeepagentsSandbox: environments names no profile, so no session has a place to run.',
      );
    }
    this.environments = [...new Set(this.#byProfile.values())];
  }
  state(
    ctx: SandboxSessionContext,
    options: Readonly<DeepagentsSandboxProfile> | undefined,
  ): ChatState {
    if (options === undefined) {
      throw new TypeError(
        `DeepagentsSandbox: eve session "${ctx.session.id}" opened a profile environment without its profile; call environment.open({ profile }).`,
      );
    }
    if (!this.#byProfile.has(options.profile)) {
      throw new Error(
        `DeepagentsSandbox: no environment for profile "${options.profile}" of eve session "${ctx.session.id}".`,
      );
    }
    return { ...chatOf(ctx), profile: options.profile };
  }
  environment(state: ChatState): StoppableSandboxEnvironment | undefined {
    return state.profile === undefined
      ? undefined
      : this.#byProfile.get(state.profile);
  }
}

const provider = defineSandboxProvider<
  DeepagentsSandboxOptions | DeepagentsProfileSandboxOptions,
  DeepagentsSandboxProfile | undefined,
  null,
  ChatState
>({
  name: 'deepagents',
  environment(
    options: DeepagentsSandboxOptions | DeepagentsProfileSandboxOptions,
  ) {
    const placement: Placement =
      'environment' in options
        ? new OnePlacement(options.environment)
        : new ProfilePlacement(options.environments);
    return {
      async prepare(ctx) {
        if (ctx.isEmpty) return null;
        throw new Error(
          'DeepagentsSandbox builds no template, so an agent with workspace files, skill files or a sandbox prepare cannot use it yet (Open R6).',
        );
      },
      async start(ctx, open: Readonly<DeepagentsSandboxProfile> | undefined) {
        const chat = placement.state(ctx, open);
        const environment = placement.environment(chat);
        if (environment === undefined) {
          throw new Error(`no environment holds chat "${chat.chatId}"`);
        }
        const sandbox = await environment.open(chat);
        return { connection: connect(environment, chat, sandbox), state: chat };
      },
      async resume(_ctx, _artifact, state: ChatState) {
        const environment = placement.environment(state);
        if (environment === undefined) {
          throw new SandboxSessionGoneError(
            `DeepagentsSandbox: no environment holds the sandbox of chat "${state.chatId}" any more.`,
          );
        }
        try {
          return connect(environment, state, await environment.resume(state));
        } catch (error) {
          if (error instanceof SandboxNotFoundError) {
            throw new SandboxSessionGoneError(error.message);
          }
          throw error;
        }
      },
      async onSessionIdle(ctx, state) {
        for (const [environment, chat] of held(placement, ctx, state)) {
          await environment.stop(chat);
        }
      },
      async onSessionEnd(ctx, state) {
        for (const [environment, chat] of held(placement, ctx, state)) {
          await environment.delete(chat);
        }
      },
    };
  },
});

/**
 * The environments that may hold the session's sandbox: the one its state
 * names, or every one for the session's chat when eve saved no state.
 */
function held(
  placement: Placement,
  ctx: SandboxSessionContext,
  state: ChatState | null,
): (readonly [StoppableSandboxEnvironment, ChatState])[] {
  if (state === null) {
    const chat = chatOf(ctx);
    return placement.environments.map((environment) => [environment, chat]);
  }
  const environment = placement.environment(state);
  return environment === undefined ? [] : [[environment, state]];
}

/**
 * eve's sandbox provider over `@deepagents/sandbox` environments: a session's
 * sandbox is the chat sandbox its id names, which every replica that reaches
 * the environment's engine finds (ADR 0005). Given one `environment`, every
 * session runs there; given `environments` by profile, the selector opens each
 * session with its profile, `environment.open({ profile })`, the session's
 * state keeps it, and `resume`, `onSessionIdle` and `onSessionEnd` reach that
 * profile's environment.
 */
export const DeepagentsSandbox: {
  readonly name: string;
  environment(
    options: WithPrepareOption<DeepagentsSandboxOptions, SandboxSession>,
  ): SandboxEnvironment<undefined, SandboxSession>;
  environment(
    options: WithPrepareOption<DeepagentsProfileSandboxOptions, SandboxSession>,
  ): SandboxEnvironment<DeepagentsSandboxProfile, SandboxSession>;
} = provider;
