import { CronExpressionParser } from 'cron-parser';
import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';

import { isRecord } from '@deepagents/context';
import {
  type ConversationArchivedError,
  type ConversationId,
  type ConversationNotFoundError,
  conversationNamespace,
} from '@deepagents/sessions';

import type { Clock } from '../../clock.ts';
import { isNamedError } from '../../is-named-error.ts';
import { NonRetryableError } from '../../non-retryable-error.ts';
import type { Wake, WakeScheduler } from '../../queue/wake-scheduler.ts';
import type { AgentPluginHost } from '../../runtime/agent-runtime.ts';

const DAY_MS = 24 * 60 * 60 * 1_000;
const CRON_LIFETIME_MS = 7 * DAY_MS;
const MAX_CRON_JOBS = 50;

const cronDefinitionSchema = z
  .object({
    id: z.uuid(),
    expression: z.string().min(1),
    prompt: z.string(),
    recurring: z.boolean(),
    timezone: z.string().min(1),
    createdAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
    nextRunAt: z.number().int().nonnegative(),
    generation: z.number().int().positive(),
  })
  .strict();

const dispatchingOccurrenceSchema = z
  .object({
    kind: z.enum(['cron', 'dynamic']),
    definitionId: z.uuid().optional(),
    generation: z.number().int().positive(),
    scheduledFor: z.number().int().nonnegative(),
    prompt: z.string(),
  })
  .strict()
  .superRefine((occurrence, context) => {
    if (
      (occurrence.kind === 'cron') !==
      (occurrence.definitionId !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'cron occurrences require definitionId and dynamic occurrences omit it',
      });
    }
  });

const schedulingStateSchema = z
  .object({
    cron: z.record(z.string(), cronDefinitionSchema),
    dynamic: z
      .object({
        prompt: z.string(),
        reason: z.string(),
        createdAt: z.number().int().nonnegative(),
        nextRunAt: z.number().int().nonnegative(),
        generation: z.number().int().positive(),
      })
      .strict()
      .optional(),
    dispatching: dispatchingOccurrenceSchema.optional(),
  })
  .strict()
  .superRefine(({ cron }, context) => {
    for (const [id, definition] of Object.entries(cron)) {
      if (id !== definition.id) {
        context.addIssue({
          code: 'custom',
          message: `cron key "${id}" does not match definition id "${definition.id}"`,
          path: ['cron', id, 'id'],
        });
      }
    }
  });

type SchedulingState = z.infer<typeof schedulingStateSchema>;
type CronDefinition = SchedulingState['cron'][string];
type DispatchingOccurrence = NonNullable<SchedulingState['dispatching']>;

function cronIn(
  { cron }: SchedulingState,
  id: string,
): CronDefinition | undefined {
  return cron[id];
}

function cronsWithout(
  { cron }: SchedulingState,
  id: string,
): SchedulingState['cron'] {
  return Object.fromEntries(Object.entries(cron).filter(([key]) => key !== id));
}

/** The conversation's stored scheduling metadata is corrupt: no retry makes it readable, and every operation on it fails closed. */
export class InvalidSchedulingMetadataError extends NonRetryableError {
  override readonly name = 'InvalidSchedulingMetadataError';
}

export interface SchedulingWake {
  conversation: ConversationId;
  kind: 'cron' | 'dynamic';
  definitionId?: string;
  generation: number;
  scheduledFor: number;
}

const schedulingWakeSchema: z.ZodType<SchedulingWake> = z
  .object({
    conversation: z
      .object({ chatId: z.string().min(1), userId: z.string().min(1) })
      .strict(),
    kind: z.enum(['cron', 'dynamic']),
    definitionId: z.uuid().optional(),
    generation: z.number().int().positive(),
    scheduledFor: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((wake, context) => {
    if ((wake.kind === 'cron') !== (wake.definitionId !== undefined)) {
      context.addIssue({
        code: 'custom',
        message: 'cron wakes require definitionId and dynamic wakes omit it',
      });
    }
  });

interface ConversationSchedulerOptions {
  scheduler: WakeScheduler<SchedulingWake>;
  host: AgentPluginHost;
  timezone: string;
  clock: Clock;
}

interface CronCreateInput {
  cron: string;
  prompt: string;
  recurring?: boolean;
}

/** Cancelling a scheduling wake failed after its metadata changed; the wake validates against the metadata and does nothing when it fires. */
class WakeCancelWarning extends Error {
  readonly code = 'DEEPAGENTS_ZUKHRUF_SCHEDULING_WAKE_CANCEL_FAILED';
  readonly detail: string;

  constructor(failure: unknown, conversation: ConversationId, wakeId: string) {
    super(
      `Cancelling a scheduling wake failed, and the wake does nothing when it fires: ${Error.isError(failure) ? failure.message : String(failure)}`,
      { cause: failure },
    );
    this.name = 'WakeCancelWarning';
    this.detail = `chat: ${conversation.chatId}, wake: ${wakeId}`;
  }
}

/** Conversation scheduling state, recurrence, and turn conversion. */
export class ConversationScheduler {
  readonly #scheduler: WakeScheduler<SchedulingWake>;
  readonly #host: ConversationSchedulerOptions['host'];
  readonly #clock: ConversationSchedulerOptions['clock'];
  readonly timezone: string;

  constructor(options: ConversationSchedulerOptions) {
    this.#scheduler = options.scheduler;
    this.#host = options.host;
    this.#clock = options.clock;
    this.timezone = ConversationScheduler.#resolveTimezone(options.timezone);
  }

  async createCron(
    conversation: ConversationId,
    input: CronCreateInput,
    operationId: string,
  ): Promise<CronDefinition> {
    const expression = input.cron.trim();
    const recurring = input.recurring ?? true;
    const createdAt = this.#clock.Date.now();
    const nextRunAt = this.#nextOccurrence(
      expression,
      this.timezone,
      createdAt,
    );
    const matches = (definition: CronDefinition) =>
      definition.expression === expression &&
      definition.prompt === input.prompt &&
      definition.recurring === recurring &&
      definition.timezone === this.timezone;

    const id = uuidv5(operationId, conversationNamespace(conversation));
    const state = await this.#read(conversation);
    const existing = cronIn(state, id);
    if (existing) {
      if (matches(existing)) return existing;
      throw new Error(`CronCreate operation "${operationId}" was reused`);
    }
    if (Object.keys(state.cron).length >= MAX_CRON_JOBS) {
      throw new Error(
        `CronCreate supports at most ${MAX_CRON_JOBS} active jobs per conversation`,
      );
    }
    const definition: CronDefinition = {
      id,
      expression,
      prompt: input.prompt,
      recurring,
      timezone: this.timezone,
      createdAt,
      expiresAt: recurring ? createdAt + CRON_LIFETIME_MS : nextRunAt,
      nextRunAt,
      generation: 1,
    };
    await this.#armCron(conversation, definition);

    let committed = definition;
    await this.#update(conversation, (current) => {
      const currentDefinition = cronIn(current, id);
      if (currentDefinition) {
        if (!matches(currentDefinition)) {
          throw new Error(`CronCreate operation "${operationId}" was reused`);
        }
        committed = currentDefinition;
        return current;
      }
      if (Object.keys(current.cron).length >= MAX_CRON_JOBS) {
        throw new Error(
          `CronCreate supports at most ${MAX_CRON_JOBS} active jobs per conversation`,
        );
      }
      return { ...current, cron: { ...current.cron, [id]: definition } };
    });
    return committed;
  }

  async cronJobs(conversation: ConversationId): Promise<CronDefinition[]> {
    const state = await this.#read(conversation);
    return Object.values(state.cron).toSorted((left, right) =>
      left.id.localeCompare(right.id),
    );
  }

  async deleteCron(conversation: ConversationId, id: string): Promise<void> {
    let removed: CronDefinition | undefined;
    await this.#update(conversation, (state) => {
      removed = cronIn(state, id);
      if (!removed) throw new Error(`CronDelete could not find job "${id}"`);
      return { ...state, cron: cronsWithout(state, id) };
    });
    if (!removed) throw new Error(`CronDelete could not find job "${id}"`);
    const wake = this.#cronWake(conversation, removed);
    try {
      await this.#scheduler.cancel(wake.id);
    } catch (error) {
      // Metadata is authoritative; a claimed/stale receipt validates and no-ops.
      process.emitWarning(new WakeCancelWarning(error, conversation, wake.id));
    }
  }

  async scheduleDynamic(
    conversation: ConversationId,
    input: { delaySeconds: number; reason: string; prompt: string },
  ): Promise<{
    scheduledFor: number;
    clampedDelaySeconds: number;
    wasClamped: boolean;
  }> {
    const rounded = Math.round(input.delaySeconds);
    const clampedDelaySeconds = Math.min(3_600, Math.max(60, rounded));
    const createdAt = this.#clock.Date.now();
    const nextRunAt = createdAt + clampedDelaySeconds * 1_000;
    const generation = ConversationScheduler.#randomGeneration();
    let previous: SchedulingState['dynamic'];
    const dynamic = {
      prompt: input.prompt,
      reason: input.reason,
      createdAt,
      nextRunAt,
      generation,
    };
    await this.#scheduler.schedule(this.#dynamicWake(conversation, dynamic));
    await this.#update(conversation, (state) => {
      previous = state.dynamic;
      return { ...state, dynamic };
    });
    if (previous) {
      const wake = this.#dynamicWake(conversation, previous);
      try {
        await this.#scheduler.cancel(wake.id);
      } catch (error) {
        // Replacement is committed; stale delivery validates and no-ops.
        process.emitWarning(
          new WakeCancelWarning(error, conversation, wake.id),
        );
      }
    }
    return {
      scheduledFor: nextRunAt,
      clampedDelaySeconds,
      wasClamped: rounded !== clampedDelaySeconds,
    };
  }

  async stopDynamic(conversation: ConversationId): Promise<number> {
    let removed: SchedulingState['dynamic'];
    await this.#update(conversation, (state) => {
      removed = state.dynamic;
      if (!removed) return state;
      const withoutDynamic = { ...state };
      delete withoutDynamic.dynamic;
      return withoutDynamic;
    });
    if (!removed) return 0;
    const wake = this.#dynamicWake(conversation, removed);
    try {
      await this.#scheduler.cancel(wake.id);
    } catch (error) {
      // Metadata is authoritative; stale delivery validates and no-ops.
      process.emitWarning(new WakeCancelWarning(error, conversation, wake.id));
    }
    return 1;
  }

  async work(): Promise<AsyncDisposable> {
    return this.#scheduler.consume(async (wake) => {
      try {
        await this.#handle(wake);
      } catch (error) {
        // A wake the chat's delete could not cancel, such as a successor armed while it ran, finds the chat gone: it is done.
        if (
          isNamedError<ConversationNotFoundError>(
            error,
            'ConversationNotFoundError',
          )
        )
          return;
        throw error;
      }
    });
  }

  async materializeDueIfEligible(conversation: ConversationId): Promise<void> {
    if (!(await this.#host.isConversationAvailable(conversation))) return;
    const state = await this.#read(conversation);
    const now = this.#clock.Date.now();
    const wake = state.dispatching
      ? this.#dispatchingWake(conversation, state.dispatching)
      : [
          ...Object.values(state.cron).map((definition) => ({
            runAt: definition.nextRunAt,
            wake: this.#cronWake(conversation, definition),
          })),
          ...(state.dynamic
            ? [
                {
                  runAt: state.dynamic.nextRunAt,
                  wake: this.#dynamicWake(conversation, state.dynamic),
                },
              ]
            : []),
        ]
          .filter(({ runAt }) => runAt <= now)
          .toSorted(
            (left, right) =>
              left.runAt - right.runAt ||
              left.wake.id.localeCompare(right.wake.id),
          )
          .at(0)?.wake;
    if (wake) await this.#handle(wake);
  }

  /** Cancels every wake the conversation's metadata names: its crons, its dynamic wake and an occurrence being dispatched. */
  async cancelWakes(conversation: ConversationId): Promise<void> {
    const state = await this.#read(conversation);
    const wakes = [
      ...Object.values(state.cron).map((definition) =>
        this.#cronWake(conversation, definition),
      ),
      ...(state.dynamic
        ? [this.#dynamicWake(conversation, state.dynamic)]
        : []),
      ...(state.dispatching
        ? [this.#dispatchingWake(conversation, state.dispatching)]
        : []),
    ];
    for (const { id } of wakes) await this.#scheduler.cancel(id);
  }

  async #handle(rawWake: Wake<SchedulingWake>): Promise<void> {
    const wake = schedulingWakeSchema.parse(rawWake.data);
    // The id covers the payload's due time; `runAt` does not, since a retried
    // delivery comes later.
    if (rawWake.id !== this.#wakeId(wake)) {
      throw new Error(
        `Scheduling wake id "${rawWake.id}" does not match its payload`,
      );
    }
    if (!(await this.#host.isConversationAvailable(wake.conversation))) return;

    const state = await this.#read(wake.conversation);
    const dispatching = this.#matchingDispatching(state, wake);
    if (dispatching) {
      await this.#dispatch(wake, dispatching);
      return;
    }
    if (state.dispatching) return;

    const definition = this.#matchingCron(state, wake);
    const dynamic = this.#matchingDynamic(state, wake);
    const prompt = definition?.prompt ?? dynamic?.prompt;
    if (prompt === undefined) return;
    if (definition && definition.nextRunAt > definition.expiresAt) {
      await this.#update(wake.conversation, (current) => {
        const expired = this.#matchingCron(current, wake);
        if (!expired) return current;
        return { ...current, cron: cronsWithout(current, expired.id) };
      });
      return;
    }

    const successor =
      definition?.recurring === true
        ? {
            ...definition,
            nextRunAt: this.#nextOccurrence(
              definition.expression,
              definition.timezone,
              Math.max(this.#clock.Date.now(), definition.nextRunAt),
            ),
            generation: definition.generation + 1,
          }
        : undefined;
    const activeSuccessor =
      successor && successor.nextRunAt <= successor.expiresAt
        ? successor
        : undefined;
    if (activeSuccessor) {
      await this.#armCron(wake.conversation, activeSuccessor);
    }

    const claimed = await this.#claimOccurrence(wake, activeSuccessor);
    if (!claimed) return;
    await this.#dispatch(wake, claimed);
  }

  async #claimOccurrence(
    wake: SchedulingWake,
    successor: CronDefinition | undefined,
  ): Promise<DispatchingOccurrence | undefined> {
    let claimed: DispatchingOccurrence | undefined;
    await this.#update(wake.conversation, (current) => {
      const concurrentClaim = this.#matchingDispatching(current, wake);
      if (concurrentClaim) {
        claimed = concurrentClaim;
        return current;
      }
      if (current.dispatching) return current;

      const currentDefinition = this.#matchingCron(current, wake);
      const currentDynamic = this.#matchingDynamic(current, wake);
      const currentPrompt = currentDefinition?.prompt ?? currentDynamic?.prompt;
      if (currentPrompt === undefined) return current;

      claimed = {
        kind: wake.kind,
        ...(wake.definitionId === undefined
          ? {}
          : { definitionId: wake.definitionId }),
        generation: wake.generation,
        scheduledFor: wake.scheduledFor,
        prompt: currentPrompt,
      };
      if (currentDynamic) {
        const withoutDynamic = { ...current };
        delete withoutDynamic.dynamic;
        return { ...withoutDynamic, dispatching: claimed };
      }

      if (!currentDefinition) return current;
      const cron = successor
        ? { ...current.cron, [currentDefinition.id]: successor }
        : cronsWithout(current, currentDefinition.id);
      return { ...current, cron, dispatching: claimed };
    });
    return claimed;
  }

  async #dispatch(
    wake: SchedulingWake,
    occurrence: DispatchingOccurrence,
  ): Promise<void> {
    const occurrenceId = this.#occurrenceId(wake);
    const schedule = {
      kind: wake.kind,
      ...(wake.definitionId === undefined
        ? {}
        : { definitionId: wake.definitionId }),
      generation: wake.generation,
      scheduledFor: wake.scheduledFor,
      occurrenceId,
    };
    try {
      await this.#host.enqueue(wake.conversation, {
        message: {
          id: occurrenceId,
          role: 'user',
          parts: [{ type: 'text', text: occurrence.prompt }],
          metadata: { zukhruf: { origin: 'scheduled', schedule } },
        },
        trigger: 'submit-message',
      });
    } catch (error) {
      // An archived conversation runs nothing on its own: the occurrence is
      // skipped, and a recurring cron's successor is already armed.
      if (
        !isNamedError<ConversationArchivedError>(
          error,
          'ConversationArchivedError',
        )
      ) {
        throw error;
      }
    }

    await this.#update(wake.conversation, (current) => {
      if (!this.#matchingDispatching(current, wake)) return current;
      const withoutDispatching = { ...current };
      delete withoutDispatching.dispatching;
      return withoutDispatching;
    });
  }

  #matchingDispatching(
    state: SchedulingState,
    wake: SchedulingWake,
  ): DispatchingOccurrence | undefined {
    const occurrence = state.dispatching;
    return occurrence?.kind === wake.kind &&
      occurrence.definitionId === wake.definitionId &&
      occurrence.generation === wake.generation &&
      occurrence.scheduledFor === wake.scheduledFor
      ? occurrence
      : undefined;
  }

  #matchingCron(
    state: SchedulingState,
    wake: SchedulingWake,
  ): CronDefinition | undefined {
    if (wake.kind !== 'cron' || wake.definitionId === undefined) return;
    const definition = cronIn(state, wake.definitionId);
    return definition?.generation === wake.generation &&
      definition.nextRunAt === wake.scheduledFor
      ? definition
      : undefined;
  }

  #matchingDynamic(
    state: SchedulingState,
    wake: SchedulingWake,
  ): SchedulingState['dynamic'] {
    if (wake.kind !== 'dynamic') return;
    return state.dynamic?.generation === wake.generation &&
      state.dynamic.nextRunAt === wake.scheduledFor
      ? state.dynamic
      : undefined;
  }

  #armCron(
    conversation: ConversationId,
    definition: CronDefinition,
  ): Promise<void> {
    return this.#scheduler.schedule(this.#cronWake(conversation, definition));
  }

  #cronWake(
    conversation: ConversationId,
    definition: CronDefinition,
  ): Wake<SchedulingWake> {
    return this.#toWake({
      conversation,
      kind: 'cron',
      definitionId: definition.id,
      generation: definition.generation,
      scheduledFor: definition.nextRunAt,
    });
  }

  #dynamicWake(
    conversation: ConversationId,
    dynamic: NonNullable<SchedulingState['dynamic']>,
  ): Wake<SchedulingWake> {
    return this.#toWake({
      conversation,
      kind: 'dynamic',
      generation: dynamic.generation,
      scheduledFor: dynamic.nextRunAt,
    });
  }

  #dispatchingWake(
    conversation: ConversationId,
    occurrence: DispatchingOccurrence,
  ): Wake<SchedulingWake> {
    return this.#toWake({
      conversation,
      kind: occurrence.kind,
      ...(occurrence.definitionId === undefined
        ? {}
        : { definitionId: occurrence.definitionId }),
      generation: occurrence.generation,
      scheduledFor: occurrence.scheduledFor,
    });
  }

  #toWake(data: SchedulingWake): Wake<SchedulingWake> {
    return {
      id: this.#wakeId(data),
      runAt: new Date(data.scheduledFor),
      data,
    };
  }

  #wakeId(wake: SchedulingWake): string {
    return uuidv5(
      JSON.stringify([
        'wake',
        wake.kind,
        wake.definitionId ?? null,
        wake.generation,
        wake.scheduledFor,
      ]),
      conversationNamespace(wake.conversation),
    );
  }

  #occurrenceId(wake: SchedulingWake): string {
    return uuidv5(
      JSON.stringify([
        'occurrence',
        wake.kind,
        wake.definitionId ?? null,
        wake.generation,
        wake.scheduledFor,
      ]),
      conversationNamespace(wake.conversation),
    );
  }

  #nextOccurrence(expression: string, timezone: string, after: number): number {
    if (expression.split(/\s+/).length !== 5) {
      throw new Error('CronCreate requires exactly five cron fields');
    }
    const oneYearLater = new Date(after);
    oneYearLater.setUTCFullYear(oneYearLater.getUTCFullYear() + 1);
    try {
      return CronExpressionParser.parse(expression, {
        currentDate: new Date(after),
        endDate: oneYearLater,
        tz: timezone,
      })
        .next()
        .getTime();
    } catch (cause) {
      throw new Error(
        'CronCreate requires a valid five-field expression with a match in the next year',
        { cause },
      );
    }
  }

  async #read(conversation: ConversationId): Promise<SchedulingState> {
    return this.#parse(await this.#host.readConversationMetadata(conversation));
  }

  async #update(
    conversation: ConversationId,
    update: (state: SchedulingState) => SchedulingState,
  ): Promise<void> {
    await this.#host.updateConversationMetadata(conversation, (stored) => {
      const state = update(this.#parse(stored));
      const metadata = stored ?? {};
      const zukhruf = ConversationScheduler.#record(metadata.zukhruf);
      return {
        ...metadata,
        zukhruf: { ...zukhruf, scheduling: state },
      };
    });
  }

  #parse(metadata: Record<string, unknown> | undefined): SchedulingState {
    if (metadata?.zukhruf === undefined) return { cron: {} };
    const zukhruf = ConversationScheduler.#record(metadata.zukhruf);
    if (zukhruf.scheduling === undefined) return { cron: {} };
    const parsed = schedulingStateSchema.safeParse(zukhruf.scheduling);
    if (!parsed.success) {
      throw new InvalidSchedulingMetadataError(
        'Invalid metadata.zukhruf.scheduling state',
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  static #record(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) {
      throw new InvalidSchedulingMetadataError(
        'Invalid metadata.zukhruf state',
      );
    }
    return value;
  }

  static #resolveTimezone(timezone: string): string {
    try {
      return new Intl.DateTimeFormat('en', {
        timeZone: timezone,
      }).resolvedOptions().timeZone;
    } catch (cause) {
      throw new Error(`Invalid scheduling timezone "${timezone}"`, { cause });
    }
  }

  static #randomGeneration(): number {
    const [high, low] = crypto.getRandomValues(new Uint32Array(2));
    return Number((BigInt(high) << 21n) | BigInt(low >>> 11)) || 1;
  }
}
