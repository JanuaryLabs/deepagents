import type { SandboxEnvironment, SandboxSession } from 'eve/sandbox';
import {
  SANDBOX_AGENT_ENV,
  type SandboxConnection,
  type SandboxSessionContext,
  SandboxSessionGoneError,
  SandboxTemplateNotProvisionedError,
  type WithPrepareOption,
  defineSandboxProvider,
} from 'eve/sandbox/provider';

import {
  type ChatSandbox,
  SandboxNotFoundError,
  type SandboxTemplateEnvironment,
  SandboxTemplateNotFoundError,
  type StoppableSandboxEnvironment,
} from '@deepagents/sandbox';

import { errors } from '../error-scope.ts';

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
 * What `prepare` built and ships with the deployment: the template each
 * profile's sessions start from, by profile name; the one environment's is
 * under `''`, as its sessions have no profile.
 */
type Templates = { readonly templates: Readonly<Record<string, string>> };

/**
 * Thrown by `prepare` for an agent with workspace files, skill files or a
 * sandbox `prepare` when an environment cannot build the template its
 * sessions start from: it does not implement `SandboxTemplateEnvironment`.
 */
export class SandboxTemplateUnsupportedError extends Error {
  override readonly name = 'SandboxTemplateUnsupportedError';
  static {
    errors.brand(this, 'SandboxTemplateUnsupportedError');
  }
  /** The environment's class, such as `AppleContainerSandboxEnvironment`. */
  readonly backend: string;

  constructor(backend: string) {
    super(
      `DeepagentsSandbox: ${backend} is no SandboxTemplateEnvironment, so it builds no template and an agent with workspace files, skill files or a sandbox prepare cannot run on it (R6).`,
    );
    this.backend = backend;
  }
}

function isTemplating(
  environment: StoppableSandboxEnvironment,
): environment is SandboxTemplateEnvironment {
  return 'buildTemplate' in environment && 'withTemplate' in environment;
}

function templating(
  environment: StoppableSandboxEnvironment,
): SandboxTemplateEnvironment {
  if (isTemplating(environment)) return environment;
  throw new SandboxTemplateUnsupportedError(environment.constructor.name);
}

/** The build sandbox of a template has no session to stop: `buildTemplate` captures it and removes it. */
async function stopBuild(): Promise<never> {
  throw new Error(
    'DeepagentsSandbox: a template build sandbox ends when buildTemplate captures it, not through its connection.',
  );
}

function connect(
  sandbox: ChatSandbox,
  stop: () => Promise<void>,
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
    stop,
    close: () => sandbox.close(),
  };
}

/** Where a provider environment's sessions live. */
abstract class Placement {
  /** A new session's state, from what its selector opened it with. */
  abstract state(
    ctx: SandboxSessionContext,
    options: Readonly<DeepagentsSandboxProfile> | undefined,
  ): ChatState;
  /** The environment of the session this state belongs to; `undefined` when none holds it any more. */
  abstract environment(
    state: ChatState,
  ): StoppableSandboxEnvironment | undefined;
  /** Every environment, for a session eve saved no state of. */
  abstract readonly environments: readonly StoppableSandboxEnvironment[];
  /** Each profile's environment; the one environment's is under `''`. */
  abstract readonly profiles: ReadonlyMap<string, StoppableSandboxEnvironment>;

  /**
   * The environments that may hold the session's sandbox: the one its state
   * names, or every one for the session's chat when eve saved no state.
   */
  holding(
    ctx: SandboxSessionContext,
    state: ChatState | null,
  ): (readonly [StoppableSandboxEnvironment, ChatState])[] {
    if (state === null) {
      const chat = this.chat(ctx);
      return this.environments.map((environment) => [environment, chat]);
    }
    const environment = this.environment(state);
    return environment === undefined ? [] : [[environment, state]];
  }

  /**
   * The session's chat: its id names the sandbox, and the person who started the
   * session owns it. A session no person started has no owner (Open R5).
   */
  protected chat(ctx: SandboxSessionContext): ChatState {
    const owner = ctx.session.auth.initiator;
    if (owner === null) {
      throw new Error(
        `eve session "${ctx.session.id}" has no initiator, and a @deepagents/sandbox chat needs its owner as userId.`,
      );
    }
    return { chatId: ctx.session.id, userId: owner.principalId };
  }
}

/** Every session in one environment. */
class OnePlacement extends Placement {
  readonly environments: readonly StoppableSandboxEnvironment[];
  readonly profiles: ReadonlyMap<string, StoppableSandboxEnvironment>;
  constructor(environment: StoppableSandboxEnvironment) {
    super();
    this.environments = [environment];
    this.profiles = new Map([['', environment]]);
  }
  state(ctx: SandboxSessionContext): ChatState {
    return this.chat(ctx);
  }
  environment(): StoppableSandboxEnvironment | undefined {
    return this.environments[0];
  }
}

/** Each session in the environment of the profile its selector names. */
class ProfilePlacement extends Placement {
  readonly profiles: ReadonlyMap<string, StoppableSandboxEnvironment>;
  readonly environments: readonly StoppableSandboxEnvironment[];
  constructor(environments: DeepagentsProfileSandboxOptions['environments']) {
    super();
    this.profiles = new Map(Object.entries(environments));
    if (this.profiles.size === 0) {
      throw new TypeError(
        'DeepagentsSandbox: environments names no profile, so no session has a place to run.',
      );
    }
    this.environments = [...new Set(this.profiles.values())];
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
    if (!this.profiles.has(options.profile)) {
      throw new Error(
        `DeepagentsSandbox: no environment for profile "${options.profile}" of eve session "${ctx.session.id}".`,
      );
    }
    return { ...this.chat(ctx), profile: options.profile };
  }
  environment(state: ChatState): StoppableSandboxEnvironment | undefined {
    return state.profile === undefined
      ? undefined
      : this.profiles.get(state.profile);
  }
}

const provider = defineSandboxProvider<
  DeepagentsSandboxOptions | DeepagentsProfileSandboxOptions,
  DeepagentsSandboxProfile | undefined,
  Templates | null,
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
        const key = ctx.templateKey({ provider: 'deepagents', version: 1 });
        const built = new Map<StoppableSandboxEnvironment, string>();
        const templates: Record<string, string> = {};
        for (const [profile, environment] of placement.profiles) {
          const template =
            built.get(environment) ??
            (await templating(environment).buildTemplate({
              key,
              prepare: (sandbox) => ctx.populate(connect(sandbox, stopBuild)),
            }));
          built.set(environment, template);
          templates[profile] = template;
        }
        return { templates };
      },
      async start(
        ctx,
        open: Readonly<DeepagentsSandboxProfile> | undefined,
        artifact: Readonly<Templates> | null,
      ) {
        const chat = placement.state(ctx, open);
        const environment = placement.environment(chat);
        if (environment === undefined) {
          throw new Error(`no environment holds chat "${chat.chatId}"`);
        }
        const sandbox = await opening(environment, chat, artifact)
          .open(chat)
          .catch(notProvisioned);
        return {
          connection: connect(sandbox, () => environment.stop(chat)),
          state: chat,
        };
      },
      async resume(_ctx, _artifact, state: ChatState) {
        const environment = placement.environment(state);
        if (environment === undefined) {
          throw new SandboxSessionGoneError(
            `DeepagentsSandbox: no environment holds the sandbox of chat "${state.chatId}" any more.`,
          );
        }
        try {
          return connect(await environment.resume(state), () =>
            environment.stop(state),
          );
        } catch (error) {
          if (error instanceof SandboxNotFoundError) {
            throw new SandboxSessionGoneError(error.message);
          }
          throw error;
        }
      },
      async onSessionIdle(ctx, state) {
        for (const [environment, chat] of placement.holding(ctx, state)) {
          await environment.stop(chat);
        }
      },
      async onSessionEnd(ctx, state) {
        for (const [environment, chat] of placement.holding(ctx, state)) {
          await environment.delete(chat);
        }
      },
    };
  },
});

/**
 * The environment whose `open` creates the session's sandbox: from the
 * template the build made for its profile, or from the environment's own
 * base when the agent needs none.
 */
function opening(
  environment: StoppableSandboxEnvironment,
  chat: ChatState,
  artifact: Readonly<Templates> | null,
): StoppableSandboxEnvironment {
  if (artifact === null) return environment;
  const profile = chat.profile ?? '';
  const template = new Map(Object.entries(artifact.templates)).get(profile);
  if (template === undefined) {
    throw new SandboxTemplateNotProvisionedError({
      providerName: 'deepagents',
      templateKey: profile,
      reason: `The build made no template for profile "${profile}".`,
    });
  }
  return templating(environment).withTemplate(template);
}

/** A create from a template the engine no longer has asks eve for a new build. */
function notProvisioned(error: unknown): never {
  if (!(error instanceof SandboxTemplateNotFoundError)) throw error;
  throw new SandboxTemplateNotProvisionedError({
    providerName: 'deepagents',
    templateKey: error.template,
    reason: error.message,
  });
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
  ): SandboxEnvironment<undefined>;
  environment(
    options: WithPrepareOption<DeepagentsProfileSandboxOptions, SandboxSession>,
  ): SandboxEnvironment<DeepagentsSandboxProfile>;
} = provider;
