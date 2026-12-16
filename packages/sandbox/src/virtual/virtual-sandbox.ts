import { createJustBashSandboxSessionFromNativeSandbox } from '@ai-sdk/sandbox-just-bash';
import {
  type CustomCommand,
  type IFileSystem,
  InMemoryFs,
  Sandbox,
  type SandboxOptions,
} from 'just-bash';

import { chatSandboxHandle } from '../session.ts';
import {
  type ChatSandbox,
  type DisposableSandbox,
  type SandboxContext,
  type SandboxEnvironment,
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
    // The adapter pins just-bash ^2 and we run ^3 for customCommands on Sandbox.
    // Its parameter is the other copy's class, whose private members make the two
    // nominally different, so no narrowing can reach it. Goes with #4043.
    createJustBashSandboxSessionFromNativeSandbox(native as never),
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
export class VirtualSandboxEnvironment implements SandboxEnvironment {
  readonly #options: VirtualSandboxEnvironmentOptions;
  readonly #filesystems = new Map<string, IFileSystem>();

  constructor(options: VirtualSandboxEnvironmentOptions = {}) {
    this.#options = options;
  }

  async open(chat: SandboxContext): Promise<ChatSandbox> {
    let fs = this.#filesystems.get(chat.chatId);
    if (fs === undefined) {
      fs = new InMemoryFs();
      this.#filesystems.set(chat.chatId, fs);
    }
    return this.#handle(chat, fs);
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
    const assertCurrent = () => {
      if (this.#filesystems.get(chat.chatId) !== fs) {
        throw new SandboxNotFoundError(chat.chatId);
      }
    };
    return chatSandboxHandle(chat.chatId, sandbox, {
      resume: async () => assertCurrent(),
      release: () => sandbox.dispose(),
      assertCurrent,
      defaultWorkingDirectory: cwd,
    });
  }
}
