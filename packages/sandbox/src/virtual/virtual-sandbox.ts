import { createJustBashSandboxSessionFromNativeSandbox } from '@ai-sdk/sandbox-just-bash';
import {
  type CustomCommand,
  type IFileSystem,
  InMemoryFs,
  Sandbox,
  type SandboxOptions,
} from 'just-bash';

import { chatSandboxHandle, guardFiles } from '../session.ts';
import {
  type ChatSandbox,
  type DisposableSandbox,
  type SandboxContext,
  type SandboxFiles,
  type SandboxFilesEnvironment,
  SandboxNotFoundError,
  type SandboxReadinessOptions,
} from '../types.ts';

export interface CreateVirtualSandboxOptions extends SandboxReadinessOptions {
  fs: IFileSystem;
  cwd?: string;
  env?: Record<string, string>;
  javascript?: SandboxOptions['javascript'];
  customCommands?: CustomCommand[];
}

export async function createVirtualSandbox({
  readiness,
  ...options
}: CreateVirtualSandboxOptions): Promise<DisposableSandbox> {
  const native = await Sandbox.create(options);
  const dispose = () => native.stop();
  const sandbox: DisposableSandbox = Object.assign(
    createJustBashSandboxSessionFromNativeSandbox(native),
    { dispose, [Symbol.asyncDispose]: dispose },
  );

  if (readiness) {
    await using onFailure = new AsyncDisposableStack();
    onFailure.defer(() => sandbox.dispose());
    await readiness(sandbox);
    onFailure.move();
  }
  return sandbox;
}

export type VirtualSandboxEnvironmentOptions = Omit<
  CreateVirtualSandboxOptions,
  'fs' | 'customCommands'
> & {
  /**
   * The custom commands of a chat's sandbox, given on every `open` or
   * `resume` with the chat it opens, so a command can act as that chat and
   * its user.
   */
  customCommands?: (chat: SandboxContext) => CustomCommand[];
};

/** A chat sandbox's `cwd` when none is given: the container backends' default workdir. */
const VIRTUAL_WORKING_DIRECTORY = '/workspace';

/**
 * Chat sandboxes of just-bash in this process, each over its own in-memory
 * filesystem, which the environment keeps until `delete`. Another process or
 * another environment does not reach them. Nothing runs between commands, so
 * it has no `stop`. Each handle runs its own interpreter over the chat's
 * filesystem; `close` ends that interpreter and keeps the files. A handle
 * whose chat was deleted rejects every operation with
 * {@link SandboxNotFoundError}, and a closed handle rejects every operation:
 * just-bash itself keeps serving a stopped interpreter, and a deleted chat's
 * filesystem lives on in the handles that hold it.
 */
export class VirtualSandboxEnvironment implements SandboxFilesEnvironment {
  readonly #options: VirtualSandboxEnvironmentOptions;
  readonly #filesystems = new Map<string, IFileSystem>();

  constructor(options: VirtualSandboxEnvironmentOptions = {}) {
    this.#options = options;
  }

  async open(chat: SandboxContext): Promise<ChatSandbox> {
    return this.#handle(chat, this.#filesystem(chat));
  }

  /** The chat's in-memory filesystem, made when it has none, as `open` makes it. */
  async create(chat: SandboxContext): Promise<void> {
    this.#filesystem(chat);
  }

  /**
   * The chat's in-memory files in this environment; a chat with none
   * rejects. Nothing runs to reach them, and no custom command or readiness
   * runs.
   */
  async files(chat: SandboxContext): Promise<SandboxFiles> {
    const fs = this.#filesystems.get(chat.chatId);
    if (fs === undefined) throw new SandboxNotFoundError(chat.chatId);
    const sandbox = await createVirtualSandbox({
      fs,
      cwd: this.#options.cwd ?? VIRTUAL_WORKING_DIRECTORY,
    });
    return guardFiles(sandbox, {
      release: () => sandbox.dispose(),
      releasedMessage: `The files handle of chat "${chat.chatId}" is closed.`,
      assertCurrent: () => this.#assertCurrent(chat, fs),
    });
  }

  /** The chat's filesystem in this environment; another one rejects. */
  async resume(chat: SandboxContext): Promise<ChatSandbox> {
    const fs = this.#filesystems.get(chat.chatId);
    if (fs === undefined) throw new SandboxNotFoundError(chat.chatId);
    return this.#handle(chat, fs);
  }

  async delete(chat: SandboxContext): Promise<void> {
    this.#filesystems.delete(chat.chatId);
  }

  #filesystem(chat: SandboxContext): IFileSystem {
    let fs = this.#filesystems.get(chat.chatId);
    if (fs === undefined) {
      fs = new InMemoryFs();
      this.#filesystems.set(chat.chatId, fs);
    }
    return fs;
  }

  /** A handle of `fs` whose chat was deleted, or opened again after that, reaches files no other handle sees. */
  #assertCurrent(chat: SandboxContext, fs: IFileSystem): void {
    if (this.#filesystems.get(chat.chatId) !== fs) {
      throw new SandboxNotFoundError(chat.chatId);
    }
  }

  /** A handle that runs its own interpreter over the chat's `fs`. */
  async #handle(chat: SandboxContext, fs: IFileSystem): Promise<ChatSandbox> {
    const {
      customCommands,
      cwd = VIRTUAL_WORKING_DIRECTORY,
      ...options
    } = this.#options;
    const sandbox = await createVirtualSandbox({
      ...options,
      cwd,
      customCommands: customCommands?.(chat),
      fs,
    });
    const assertCurrent = () => this.#assertCurrent(chat, fs);
    return chatSandboxHandle(chat.chatId, sandbox, {
      resume: async () => assertCurrent(),
      release: () => sandbox.dispose(),
      assertCurrent,
      defaultWorkingDirectory: cwd,
    });
  }
}
