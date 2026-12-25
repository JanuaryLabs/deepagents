import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';

import type { StreamStore } from '@deepagents/context';
import {
  type AgentDirectory,
  type AgentThread,
  type ConversationId,
  ConversationNotFoundError,
  conversationNamespace,
} from '@deepagents/sessions';

import type {
  StoppableSandboxDeclaration,
  ZukhrufSandbox,
  ZukhrufSandboxDeclaration,
} from '../agent.ts';
import type { AgentDeclarationRegistry } from '../control-plane/agent-declaration-registry.ts';
import type {
  Admission,
  AgentResidency,
} from '../control-plane/agent-residency.ts';
import { NonRetryableError } from '../non-retryable-error.ts';
import type { Wake, WakeScheduler } from '../queue/wake-scheduler.ts';
import type { SandboxIdleWake } from '../sandbox/sandbox-idle-wake.ts';
import type { AdmissionScope } from '../storage/agent-storage.ts';
import {
  type ConversationStatusProjector,
  conversationStatusOf,
} from './conversation-status/projector.ts';
import type { SettleFollowUp } from './turn-settlement.ts';

const sandboxIdleWakeSchema: z.ZodType<SandboxIdleWake> = z
  .object({
    conversation: z
      .object({ chatId: z.string().min(1), userId: z.string().min(1) })
      .strict(),
    turnId: z.string().min(1).nullable(),
    scheduledFor: z.number().int().nonnegative(),
  })
  .strict();

/**
 * How long a borrow may take to open its sandbox before the stop armed in case
 * its process dies can stop that sandbox: an hour, which is also how long the
 * storages' turn queues let a turn run by default, its sandbox's open included.
 */
const OPEN_LIMIT_MS = 3_600_000;

function stoppable(
  sandbox: ZukhrufSandboxDeclaration,
): sandbox is StoppableSandboxDeclaration {
  return sandbox.idleTimeoutMs !== undefined;
}

/** An idle chat's latest turn has no finish time: its stream contradicts the chat's status, which no retry changes. */
export class UnfinishedIdleTurnError extends NonRetryableError {
  override readonly name = 'UnfinishedIdleTurnError';
}

/** Cancelling a chat's armed idle stop failed as its next turn started; a late stop finds the chat busy and does nothing. */
class IdleStopCancelWarning extends Error {
  readonly code = 'DEEPAGENTS_ZUKHRUF_IDLE_STOP_CANCEL_FAILED';
  readonly detail: string;

  constructor(failure: unknown, conversation: ConversationId, turnId: string) {
    super(
      `Cancelling a chat's idle stop failed, and a late stop finds the chat busy and does nothing: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'IdleStopCancelWarning';
    this.detail = `chat: ${conversation.chatId}, turn: ${turnId}`;
  }
}

/** Recording a plugin's use of a chat's sandbox before it opens failed; the borrow goes on, and records it once the sandbox is open. */
class SandboxUseWarning extends Error {
  readonly code = 'DEEPAGENTS_ZUKHRUF_SANDBOX_USE_FAILED';
  readonly detail: string;

  constructor(failure: unknown, conversation: ConversationId) {
    super(
      `Recording a plugin's use of a chat's sandbox before it opens failed, so a stop due for an earlier use can stop it, and no stop is armed for a borrow that ends before it arms its own: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'SandboxUseWarning';
    this.detail = `chat: ${conversation.chatId}`;
  }
}

/** Arming a chat's idle stop after a plugin borrowed its sandbox failed; a stop armed earlier or the next turn's stops it instead. */
class IdleStopArmWarning extends Error {
  readonly code = 'DEEPAGENTS_ZUKHRUF_IDLE_STOP_ARM_FAILED';
  readonly detail: string;

  constructor(failure: unknown, conversation: ConversationId) {
    super(
      `Arming a chat's idle stop after a plugin borrowed its sandbox failed, so a stop armed earlier or the next turn's stops it instead: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'IdleStopArmWarning';
    this.detail = `chat: ${conversation.chatId}`;
  }
}

export interface SandboxIdleStopOptions {
  wakes: WakeScheduler<SandboxIdleWake>;
  declarations: AgentDeclarationRegistry;
  directory: AgentDirectory;
  streams: StreamStore;
  residency: AgentResidency;
  conversationStatus: ConversationStatusProjector;
}

/**
 * Stops a chat's sandbox once the chat has been idle for its idle time,
 * keeping its files: the next turn's resume starts it again. The idle time is
 * the declaration's `idleTimeoutMs`, and none while the chat is archived. The
 * stop is a wake armed by this settle follow-up once a turn has settled and
 * the chat is idle, at the turn's finish plus the idle time, by a plugin's
 * borrow, or by the archive itself; when it fires, the chat and the last use
 * of its sandbox are checked again inside its tree's admission, so no turn can
 * be pushed and no borrow recorded between the check and the stop. A runtime
 * has one only when an agent of its tree has a sandbox that can stop.
 */
export class SandboxIdleStop implements SettleFollowUp {
  readonly name = 'sandbox-idle-stop';
  readonly #wakes: WakeScheduler<SandboxIdleWake>;
  readonly #declarations: AgentDeclarationRegistry;
  readonly #directory: AgentDirectory;
  readonly #streams: StreamStore;
  readonly #residency: AgentResidency;
  readonly #conversationStatus: ConversationStatusProjector;

  private constructor(options: SandboxIdleStopOptions) {
    this.#wakes = options.wakes;
    this.#declarations = options.declarations;
    this.#directory = options.directory;
    this.#streams = options.streams;
    this.#residency = options.residency;
    this.#conversationStatus = options.conversationStatus;
  }

  /** The idle stop of the tree's agents, or none when no agent's sandbox can stop. */
  static of(options: SandboxIdleStopOptions): SandboxIdleStop | undefined {
    return options.declarations
      .values()
      .some(({ sandbox }) => stoppable(sandbox))
      ? new SandboxIdleStop(options)
      : undefined;
  }

  /**
   * Arms the chat's stop when the chat is idle after its latest turn, inside
   * its tree's admission. An archive marks the chat in an admission of its
   * own and only then cancels the stop the latest turn armed, so the stop
   * is either armed before the mark, and cancelled, or after it, due at once.
   */
  async run(conversation: ConversationId): Promise<void> {
    const member = await this.#directory.load(conversation);
    if (!member) return;
    await this.#residency.admit(member, async (admission) => {
      const thread = await admission.directory.load(conversation);
      if (thread?.lastTurnId === undefined) return;
      const idleTime = this.#idleTime(thread);
      if (idleTime === undefined) return;
      const status = await conversationStatusOf(admission, conversation);
      if (status.type === 'active') return;
      const stream = await admission.streams.getStream(thread.lastTurnId);
      if (typeof stream?.finishedAt !== 'number') {
        throw new UnfinishedIdleTurnError(
          `SandboxIdleStop: the latest turn "${thread.lastTurnId}" of idle chat "${conversation.chatId}" has not finished`,
        );
      }
      await this.#wakes.schedule(
        this.#toWake({
          conversation: thread.conversation,
          turnId: thread.lastTurnId,
          scheduledFor: stream.finishedAt + idleTime,
        }),
      );
    });
  }

  /**
   * Cancels the stop armed for the thread's latest turn, as the chat's next
   * turn starts. It never rejects, so the turn runs: a failure is a process
   * warning, and a stop still delivered finds the chat active or on a later
   * turn and does nothing.
   */
  async cancel(thread: AgentThread): Promise<void> {
    const turnId = thread.lastTurnId;
    if (turnId === undefined) return;
    const idleTime = this.#idleTime(thread);
    if (idleTime === undefined) return;
    try {
      const stream = await this.#streams.getStream(turnId);
      if (typeof stream?.finishedAt !== 'number') return;
      await this.#wakes.cancel(
        this.#wakeId({
          conversation: thread.conversation,
          turnId,
          scheduledFor: stream.finishedAt + idleTime,
        }),
      );
    } catch (error) {
      process.emitWarning(
        new IdleStopCancelWarning(error, thread.conversation, turnId),
      );
    }
  }

  /**
   * Borrows the chat's sandbox with `acquire` for a plugin, outside a turn.
   * The borrow is the sandbox's last use from before `acquire` runs, so a
   * stop due for an earlier use that fires meanwhile stops nothing, and a
   * stop is armed with that use in case this process dies before it arms
   * another: due idleTimeoutMs and an hour for the open after it. The idle
   * window starts once `acquire`, which can start the sandbox, has ended: the
   * borrow is recorded again, and arms a stop idleTimeoutMs from then. No
   * earlier stop is cancelled: each finds the later use when it fires. An
   * active chat's borrow records and arms nothing, as its turn's settle arms
   * the stop. The borrow rejects as `acquire` does, and with
   * ConversationNotFoundError when a record finds the session being deleted or
   * deleted: the first before `acquire` runs, the second once `remove` has
   * closed the handle and removed the sandbox, which `acquire` can have started
   * after the delete removed it. Any other failure to record or arm is a
   * process warning. The borrower uses the sandbox after this, so an archived
   * chat's window is its declaration's idle time too.
   */
  async borrow(
    { chatId, userId }: ConversationId,
    {
      acquire,
      remove,
    }: {
      acquire: () => Promise<ZukhrufSandbox>;
      remove: () => Promise<void>;
    },
  ): Promise<ZukhrufSandbox> {
    const conversation = { chatId, userId };
    try {
      await this.#recordUse(conversation, (admission, stop) =>
        admission.sandboxIdleWakes.schedule(
          this.#toWake({
            ...stop,
            scheduledFor: stop.scheduledFor + OPEN_LIMIT_MS,
          }),
        ),
      );
    } catch (error) {
      if (error instanceof ConversationNotFoundError) throw error;
      process.emitWarning(new SandboxUseWarning(error, conversation));
    }
    const sandbox = await acquire();
    try {
      await this.#recordUse(conversation, (_admission, stop) =>
        this.#wakes.schedule(this.#toWake(stop)),
      );
    } catch (error) {
      if (error instanceof ConversationNotFoundError) {
        await remove();
        throw error;
      }
      process.emitWarning(new IdleStopArmWarning(error, conversation));
    }
    return sandbox;
  }

  /**
   * Records a use of the chat's sandbox while the chat is idle, in an
   * admission to its tree, which runs `arm` with the stop due once the sandbox
   * has been idle since that use, keyed on the chat's latest turn (none before
   * the first). An active chat's use needs neither, so its status is read
   * before the admission too: the use then does not wait for the tree's lock.
   */
  async #recordUse(
    conversation: ConversationId,
    arm: (admission: Admission, stop: SandboxIdleWake) => Promise<void>,
  ): Promise<void> {
    const member = await this.#directory.load(conversation);
    const idleTimeoutMs = this.#stoppableSandbox(member)?.idleTimeoutMs;
    if (idleTimeoutMs === undefined || idleTimeoutMs === false) return;
    const { type } = await this.#conversationStatus.read(conversation);
    if (type === 'active') return;
    await this.#residency.admit(member ?? conversation, async (admission) => {
      const status = await conversationStatusOf(admission, conversation);
      if (status.type === 'active') return;
      const thread = await admission.directory.load(conversation);
      const turnId = thread?.lastTurnId ?? null;
      const usedAt = await admission.sandboxUses.record(
        conversation.chatId,
        turnId,
      );
      await arm(admission, {
        conversation,
        turnId,
        scheduledFor: usedAt + idleTimeoutMs,
      });
    });
  }

  /**
   * Schedules the stop of `member`'s sandbox, due at `archivedAt`, in the
   * admission that archives it, keyed on its latest turn: any worker delivers
   * it, and retries a stop that fails. The archive ends the idle window of the
   * sandbox's last use, so that use is forgotten. A turn of the member still
   * running is cancelled after the admission; its settle arms the stop again,
   * at once, as an archived chat's idle time is none.
   */
  async archive(
    scope: AdmissionScope,
    member: AgentThread,
    archivedAt: number,
  ): Promise<void> {
    if (!this.#stoppableSandbox(member)) return;
    await scope.sandboxUses.forget(member.conversation.chatId);
    await scope.sandboxIdleWakes.schedule(
      this.#toWake({
        conversation: member.conversation,
        turnId: member.lastTurnId ?? null,
        scheduledFor: archivedAt,
      }),
    );
  }

  work(): Promise<AsyncDisposable> {
    return this.#wakes.consume((wake) => this.#handle(wake));
  }

  /**
   * Stops the sandbox when the wake's turn is still the chat's latest and the
   * chat is idle. A wake that comes before the sandbox has been idle for
   * idleTimeoutMs since its last use after that turn arms the stop for the end
   * of that window instead: that use's own stop when it is armed, and a stop
   * nobody else arms when the borrow could not arm it or a deploy raised
   * idleTimeoutMs. The wake of a session being deleted, or deleted, removes
   * the sandbox: a borrow whose process died can have started it after the
   * delete removed it.
   */
  async #handle(raw: Wake<SandboxIdleWake>): Promise<void> {
    const wake = sandboxIdleWakeSchema.parse(raw.data);
    // The id covers the payload's due time; `runAt` does not, since a retried
    // delivery comes later.
    if (raw.id !== this.#wakeId(wake)) {
      throw new Error(
        `Sandbox idle wake id "${raw.id}" does not match its payload`,
      );
    }
    const thread = await this.#directory.load(wake.conversation);
    const sandbox = this.#stoppableSandbox(thread);
    if (!sandbox) return;
    try {
      await this.#residency.admit(
        thread ?? wake.conversation,
        async (admission) => {
          const current = await admission.directory.load(wake.conversation);
          if ((current?.lastTurnId ?? null) !== wake.turnId) return;
          const status = await conversationStatusOf(
            admission,
            wake.conversation,
          );
          if (status.type === 'active') return;
          const use = await admission.sandboxUses.lastUse(
            wake.conversation.chatId,
          );
          if (use?.turnId === wake.turnId && sandbox.idleTimeoutMs !== false) {
            const scheduledFor = use.usedAt + sandbox.idleTimeoutMs;
            if (wake.scheduledFor < scheduledFor) {
              await admission.sandboxIdleWakes.schedule(
                this.#toWake({ ...wake, scheduledFor }),
              );
              return;
            }
          }
          await sandbox.environment.stop(wake.conversation);
        },
      );
    } catch (error) {
      if (!(error instanceof ConversationNotFoundError)) throw error;
      await sandbox.environment.delete(wake.conversation);
    }
  }

  /**
   * Milliseconds the sandbox of `thread` keeps running once its chat is idle:
   * none while the chat is archived. Undefined when nothing stops it.
   */
  #idleTime(thread: AgentThread): number | undefined {
    const sandbox = this.#stoppableSandbox(thread);
    if (!sandbox) return undefined;
    if (thread.archivedAt !== undefined) return 0;
    return sandbox.idleTimeoutMs === false ? undefined : sandbox.idleTimeoutMs;
  }

  /**
   * The sandbox of the chat's agent when it can stop. A chat with no thread
   * yet has only the root's, which a plugin borrow opens.
   */
  #stoppableSandbox(
    thread: AgentThread | undefined,
  ): StoppableSandboxDeclaration | undefined {
    const declaration = thread
      ? this.#declarations.get(thread.declarationName)
      : this.#declarations.root;
    const sandbox = declaration?.sandbox;
    return sandbox && stoppable(sandbox) ? sandbox : undefined;
  }

  #toWake(data: SandboxIdleWake): Wake<SandboxIdleWake> {
    return { id: this.#wakeId(data), runAt: new Date(data.scheduledFor), data };
  }

  #wakeId(wake: SandboxIdleWake): string {
    return uuidv5(
      JSON.stringify(['sandbox-idle', wake.turnId, wake.scheduledFor]),
      conversationNamespace(wake.conversation),
    );
  }
}
