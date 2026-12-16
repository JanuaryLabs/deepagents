import type { SandboxSession } from 'eve/sandbox';
import {
  SANDBOX_AGENT_ENV,
  type SandboxConnection,
  type SandboxProvider,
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

/** What eve saves with the session, so `resume` reaches the chat as its owner. */
type ChatState = { readonly chatId: string; readonly userId: string };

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

/**
 * eve's sandbox provider over one `@deepagents/sandbox` environment: a
 * session's sandbox is the chat sandbox its id names, which every replica that
 * reaches the environment's engine finds (ADR 0005).
 */
export const DeepagentsSandbox: SandboxProvider<
  WithPrepareOption<DeepagentsSandboxOptions, SandboxSession>,
  undefined,
  SandboxSession
> = defineSandboxProvider({
  name: 'deepagents',
  environment({ environment }: DeepagentsSandboxOptions) {
    return {
      async prepare(ctx) {
        if (ctx.isEmpty) return null;
        throw new Error(
          'DeepagentsSandbox builds no template, so an agent with workspace files, skill files or a sandbox prepare cannot use it yet (Open R6).',
        );
      },
      async start(ctx) {
        const chat = chatOf(ctx);
        const sandbox = await environment.open(chat);
        return { connection: connect(environment, chat, sandbox), state: chat };
      },
      async resume(_ctx, _artifact, state: ChatState) {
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
        await environment.stop(state ?? chatOf(ctx));
      },
      async onSessionEnd(ctx, state) {
        await environment.delete(state ?? chatOf(ctx));
      },
    };
  },
});
