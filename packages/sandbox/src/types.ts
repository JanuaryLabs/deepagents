import type {
  Experimental_SandboxRunOptions,
  ToolResultOutput,
} from '@ai-sdk/provider-utils';
import type { Experimental_SandboxSession, Tool } from 'ai';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /**
   * The full length of `stdout` when a run with `maxOutputLength` kept only a
   * prefix of it. A backend that does not bound its output leaves it out.
   */
  stdoutLength?: number;
  /** As `stdoutLength`, for `stderr`. */
  stderrLength?: number;
  /** Host-only data omitted from model-facing tool output. */
  meta?: Record<string, unknown>;
  teeFiles?: Array<{
    command: string;
    stdoutFile: string;
  }>;
}

/**
 * What every sandbox offers its user: the AI SDK sandbox session, whose `run`
 * may also return {@link CommandResult}'s host-only fields. A value of this
 * type is a valid `Experimental_SandboxSession`. It has no lifecycle: who ends
 * a sandbox, and how, depends on how it was made.
 */
export interface SandboxSession extends Omit<
  Experimental_SandboxSession,
  'run'
> {
  readonly run: (
    options: Experimental_SandboxRunOptions,
  ) => PromiseLike<CommandResult>;
}

/** A sandbox from a `create*Sandbox` factory, which its owner disposes. */
export interface DisposableSandbox extends SandboxSession, AsyncDisposable {
  /**
   * Release what this sandbox created, and leave what it attached to (a
   * container, VM or remote sandbox it found by name or id). Called
   * explicitly, or automatically at scope exit via `await using`.
   */
  dispose(): Promise<void>;
}

/** The chat whose sandbox an environment opens, resumes, stops or deletes. */
export interface SandboxContext {
  /** Names and finds the chat's sandbox, with the environment's namespace. */
  readonly chatId: string;
  /**
   * The user the chat belongs to. The environment passes it to its per-chat
   * callbacks (`customCommands`, `volumes`, a host sandboxer's `policy`), so
   * a command can act as that user; it never names or finds the sandbox,
   * which is the chat's alone.
   */
  readonly userId: string;
}

/**
 * A live handle to one chat's sandbox, from {@link SandboxEnvironment.open}
 * or {@link SandboxEnvironment.resume}.
 * Other handles, in this process or another, can reach the same sandbox.
 * Once {@link SandboxEnvironment.delete} removes the chat's sandbox, every
 * operation of a handle opened before it (`run`, `spawn`, each file
 * operation and `resume`) rejects with {@link SandboxNotFoundError}, also
 * after the chat is opened again; the owner closes the handle and opens the
 * chat again.
 */
export interface ChatSandbox extends SandboxSession, AsyncDisposable {
  /**
   * The absolute directory commands start in and relative paths resolve
   * against. A container's is the workdir it was created with; a sandbox over
   * the host's own filesystem, such as MXC's, works in its chat's folder.
   */
  readonly defaultWorkingDirectory: string;
  /**
   * Makes the sandbox this handle holds usable again: starts it when it is
   * stopped, and resolves at once when it runs. Rejects with
   * {@link SandboxNotFoundError} when the sandbox no longer exists, or when
   * another sandbox now has its name; the owner then closes this handle and
   * opens the chat again. Never creates a sandbox. A caller with no handle
   * uses {@link SandboxEnvironment.resume}.
   */
  resume(): Promise<void>;
  /**
   * Releases what this process holds for the sandbox, such as the engine
   * client or the VM connection. Never stops, starts or removes the sandbox.
   * Runs once; `[Symbol.asyncDispose]` is the same call. Afterwards every
   * operation of this handle rejects, and never with
   * {@link SandboxNotFoundError}: using a closed handle is a bug in its
   * owner, not a sandbox that is gone.
   */
  close(): Promise<void>;
}

/**
 * Where the sandboxes of chats live: a backend's options and a namespace.
 * Building one does no I/O. Each chat has one sandbox, which the backend
 * names from the namespace and the chat's id; the caller never names it.
 * Options apply only when `open` creates the sandbox: an existing sandbox
 * keeps the configuration it was created with.
 */
export interface SandboxEnvironment {
  /**
   * The chat's sandbox, live: attached when it runs, started when it is
   * stopped, created when there is none. Two callers that open the same chat
   * at once get the same sandbox.
   */
  open(chat: SandboxContext): Promise<ChatSandbox>;
  /**
   * The chat's existing sandbox, live: attached when it runs, started when it
   * is stopped. Never creates one: rejects with {@link SandboxNotFoundError}
   * when the chat has no sandbox, and an `open` after that creates it. Runs
   * `readiness` as `open` does, and on failure closes the handle and keeps
   * the sandbox. Any other failure, such as an engine outage, propagates
   * unchanged.
   */
  resume(chat: SandboxContext): Promise<ChatSandbox>;
  /**
   * Removes the chat's sandbox and everything in it outside its volumes.
   * Never starts it, never touches a volume, and resolves when there is none.
   */
  delete(chat: SandboxContext): Promise<void>;
}

/** An environment whose sandboxes can stop and keep their files. */
export interface StoppableSandboxEnvironment extends SandboxEnvironment {
  /**
   * Stops the chat's sandbox and keeps its files, so the next `open` or
   * `resume` starts it again. Never starts it; resolves when it is already
   * stopped or there is none.
   */
  stop(chat: SandboxContext): Promise<void>;
}

/** What {@link SandboxTemplateEnvironment.buildTemplate} builds a template from. */
export interface SandboxTemplateOptions {
  /**
   * Names the template together with the environment's base: the same key on
   * the same base gives the same template, in this process or another.
   */
  key: string;
  /**
   * Sets up the build sandbox, a sandbox of no chat. What it leaves in the
   * sandbox's filesystem is the template. Runs once per template; the handle
   * is closed when it settles.
   */
  prepare(sandbox: ChatSandbox): Promise<void>;
  /** Ends a wait for another build of the key, and the build between its steps. */
  signal?: AbortSignal;
}

/**
 * An environment whose sandboxes can start from a template: a sandbox set up
 * once and captured, which each new chat sandbox starts as.
 */
export interface SandboxTemplateEnvironment extends StoppableSandboxEnvironment {
  /**
   * The template of `key` on this environment's base: built when it does not
   * exist yet, by running `prepare` in a build sandbox and capturing it, and
   * given as it is when it does. Concurrent builds of one key, in this process
   * or another, build it once: each waits for the build in progress. A build
   * whose `prepare` rejects leaves no template and rejects with its error.
   * Resolves to the template's name, which {@link withTemplate} takes.
   */
  buildTemplate(options: SandboxTemplateOptions): Promise<string>;
  /**
   * This environment, with the same namespace and so the same chat sandboxes,
   * whose `open` creates a missing chat sandbox from `template`. Does no I/O.
   * Creating a sandbox from a template that does not exist rejects with
   * {@link SandboxTemplateNotFoundError}.
   */
  withTemplate(template: string): StoppableSandboxEnvironment;
}

/**
 * The template a sandbox was to be created from does not exist: it was never
 * built on this engine, or it was removed. Nothing was created; the owner
 * builds the template again.
 */
export class SandboxTemplateNotFoundError extends Error {
  readonly template: string;

  constructor(template: string, options?: ErrorOptions) {
    super(`The sandbox template "${template}" does not exist.`, options);
    this.name = 'SandboxTemplateNotFoundError';
    this.template = template;
  }
}

/**
 * The files of one chat's sandbox, from {@link SandboxFilesEnvironment.files},
 * in whatever state the sandbox is: no call starts it or runs a command in
 * it. Relative paths resolve against the sandbox's working directory, as a
 * {@link ChatSandbox}'s do. A path that only a running sandbox reaches, such
 * as a container's tmpfs mount, rejects with {@link SandboxNotRunningError}
 * while it does not run. Once the chat's sandbox is deleted, every call
 * rejects with {@link SandboxNotFoundError}. Disposing it releases what this
 * process holds, such as the engine client, and never touches the sandbox;
 * afterwards every call rejects with an Error that names the chat.
 */
export interface SandboxFiles
  extends
    Pick<SandboxSession, 'readBinaryFile' | 'writeBinaryFile' | 'stat'>,
    AsyncDisposable {}

/**
 * An environment that reaches a chat sandbox's files without running it. Only
 * `create` makes a sandbox; reaching the files never does, so a read of a chat
 * with no sandbox leaves nothing behind.
 */
export interface SandboxFilesEnvironment extends SandboxEnvironment {
  /**
   * Makes the chat's sandbox without starting it when the chat has none, as
   * `open` would make it, so `files` reaches it and the next `open` starts it
   * with the files written there. Leaves an existing sandbox as it is, in
   * whatever state. Never starts a sandbox and never runs a command. Two
   * callers at once get the same sandbox.
   */
  create(chat: SandboxContext): Promise<void>;
  /**
   * The files of the chat's existing sandbox, in whatever state. Never
   * creates or starts the sandbox and never runs a command in it: rejects
   * with {@link SandboxNotFoundError} when the chat has none, as `resume`
   * does.
   */
  files(chat: SandboxContext): Promise<SandboxFiles>;
}

/**
 * The environment behind a sandbox no longer exists (its container was
 * removed), so every operation of that sandbox rejects with this error until
 * its owner acquires a new one by name, or closes the handle and opens the
 * chat again. A failed command is not this error.
 */
export class SandboxNotFoundError extends Error {
  constructor(sandbox: string, options?: ErrorOptions) {
    super(`The sandbox "${sandbox}" no longer exists.`, options);
    this.name = 'SandboxNotFoundError';
  }
}

/**
 * A {@link SandboxFiles} call reached a path that only a command in the
 * running sandbox reaches, such as a container's tmpfs mount or `/proc`,
 * while the sandbox does not run. The call changed nothing; the caller opens
 * the chat to reach the path.
 */
export class SandboxNotRunningError extends Error {
  constructor(sandbox: string, path: string, options?: ErrorOptions) {
    super(
      `The sandbox "${sandbox}" does not run, and only a command in it reaches "${path}".`,
      options,
    );
    this.name = 'SandboxNotRunningError';
  }
}

/**
 * Readiness option accepted by every sandbox factory and environment.
 * Readiness is workload policy supplied by the caller. The hook runs once per
 * `create`, `open` or `resume`, so it must be safe to repeat, and gates its
 * return; on failure the sandbox is released and the error propagates, so
 * callers either receive a sandbox that satisfies their readiness condition
 * or no sandbox at all. Recurring health monitoring stays the caller's
 * responsibility.
 *
 * @example
 * ```typescript
 * const sandbox = await createMicrosandboxSandbox({
 *   readiness: (sandbox) => startDaemon(sandbox),
 * });
 * ```
 */
export interface SandboxReadinessOptions {
  readiness?: (sandbox: SandboxSession) => void | Promise<void>;
}

/**
 * Input schema exposed by the bash tool. `reasoning` is required for an
 * auditable explanation of every model-initiated command.
 */
export interface BashToolInput {
  command: string;
  reasoning: string;
}

export type BashToolResult = CommandResult;

export interface ReadFileToolInput {
  path: string;
  /** 1-based line number to start at for text files. */
  offset?: number;
  /** Number of text lines to return from `offset`. */
  limit?: number;
}

export interface WriteFileToolInput {
  path: string;
  content: string;
}

export type WriteFileToolResult = { success: true } | CommandResult;

export interface BeforeBashCallInput {
  command: string;
}

export interface BeforeBashCallOutput {
  command: string;
}

export interface AfterBashCallInput {
  command: string;
  result: CommandResult;
}

export interface AfterBashCallOutput {
  result?: CommandResult;
  meta?: Record<string, unknown>;
}

export interface CreateBashToolOptions<
  SANDBOX extends SandboxSession = SandboxSession,
> {
  sandbox: SANDBOX;
  /**
   * Absolute directory every command starts in, created when the tool is created.
   * When omitted, commands run in the sandbox's default working directory and
   * relative paths resolve against it.
   */
  workingDirectory?: string;
  files?: Record<string, string>;
  uploadDirectory?: {
    source: string;
    include?: string;
  };
  extraInstructions?: string;
  onBeforeBashCall?: (
    input: BeforeBashCallInput,
  ) => BeforeBashCallOutput | undefined;
  onAfterBashCall?: (
    input: AfterBashCallInput,
  ) => AfterBashCallOutput | undefined;
  maxOutputLength?: number;
  maxFiles?: number;
  experimentalTeeTransform?: boolean;
}

export type WrappedBashTool = Tool<BashToolInput, BashToolResult>;
export type ReadFileTool = Tool<ReadFileToolInput, ToolResultOutput>;
export type WriteFileTool = Tool<WriteFileToolInput, WriteFileToolResult>;

/**
 * The tools a sandbox shows the model: always `bash`, plus `readFile` and
 * `writeFile` when the host exposes them.
 */
export type SandboxTools = { bash: WrappedBashTool };

/** The tools `createBashTool` builds: bash and both file tools. */
export type BashToolkitTools = SandboxTools & {
  readFile: ReadFileTool;
  writeFile: WriteFileTool;
};

/**
 * A sandbox and the tools an agent shows the model for it. The agent gives the
 * model `tools` and the AI SDK `sandbox`; it calls no tool by name, so a host
 * that shows the model only bash passes `{ tools: { bash }, sandbox }`.
 */
export interface AgentSandbox<
  TOOLS extends SandboxTools = SandboxTools,
  SANDBOX extends SandboxSession = SandboxSession,
> {
  tools: TOOLS;
  sandbox: SANDBOX;
}

/** What `createBashTool` returns: every tool it builds, and its sandbox. */
export interface BashToolkit<
  SANDBOX extends SandboxSession = SandboxSession,
> extends AgentSandbox<BashToolkitTools, SANDBOX> {
  bash: WrappedBashTool;
}
