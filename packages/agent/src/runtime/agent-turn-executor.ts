import {
  type UIMessage,
  type UIMessageStreamWriter,
  jsonSchema,
  smoothStream,
  tool,
} from 'ai';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  type AvailableSkill,
  ContextEngine,
  type ContextStore,
  type MessageFragment,
  type StreamManager,
  agent,
  assistant,
  chat,
  collectExplicitSkillMentions,
  isRecord,
  role,
  stripReminders,
  user,
  verbatim,
} from '@deepagents/context';
import { type ElementDescriptor, elementsSchema } from '@deepagents/elements';
import {
  elementsFragment,
  elementsStreamTransform,
} from '@deepagents/elements/context';
import {
  type AgentThread,
  type ConversationId,
  ModelOnlyContentKind,
  type SessionTitles,
  contentKindMetadata,
  sessionText,
} from '@deepagents/sessions';
import type {
  AgentToolContext,
  InterAgentCommunication,
  Team,
} from '@deepagents/team';

import type { AgentDeclaration, ZukhrufSandbox } from '../agent.ts';
import type { Clock } from '../clock.ts';
import type { AgentControlPlane } from '../control-plane/agent-control-plane.ts';
import type { MailboxCoordinator } from '../mailbox/coordinator.ts';
import type { ConsumeContext, TurnRef } from '../queue/turn-queue.ts';
import type { TurnContext } from '../turn-context.ts';
import type { ApprovalController } from './approval-controller.ts';
import { createCompaction } from './compaction.ts';
import type { ConversationSandboxes } from './conversation-sandboxes.ts';
import {
  type AgentSkills,
  type SkillPrompts,
  createAgentSkills,
  discoverAgentSkills,
  loadSkillPrompts,
} from './plugin/agent-skills.ts';
import type { PluginManager } from './plugin/plugin-manager.ts';
import type { SandboxIdleStop } from './sandbox-idle-stop.ts';
import { recordTurnAborted } from './turn-aborted.ts';
import type { TurnInterruption } from './turn-interruption.ts';
import type { TurnSettlement } from './turn-settlement.ts';
import { isUserQuestion } from './user-question.ts';

type TurnPlugins = Pick<
  PluginManager,
  'tools' | 'skillsByAgent' | 'runtimeContext' | 'configureTelemetry'
>;

export interface AgentTurnExecutorOptions {
  store: ContextStore;
  streams: StreamManager;
  controlPlane: AgentControlPlane;
  mailbox: MailboxCoordinator;
  approvals: ApprovalController;
  team: Team;
  plugins: TurnPlugins;
  /** The sandbox of each conversation, which a turn borrows. */
  sandboxes: ConversationSandboxes;
  /** Cancels the idle stop of a chat's previous turn as its next turn starts; none when no agent stops idle sandboxes. */
  idleStop: SandboxIdleStop | undefined;
  /** Completes every delivery that does not park, recording its settle intents. */
  settlement: Pick<TurnSettlement, 'complete' | 'completeEmptyWake'>;
  /** Signals that the conversation's status may have changed. Never rejects. */
  publishConversationStatus: (conversation: ConversationId) => Promise<void>;
  /** Whether the tree `thread` is in is archived. */
  inArchivedTree: (thread: AgentThread) => Promise<boolean>;
  /** Ends a queued message turn of an archived tree that this worker holds. */
  interruption: Pick<TurnInterruption, 'interruptHeld'>;
  /** Titles a root session beside its turn. */
  titles: Pick<SessionTitles, 'start'>;
  /** The time compaction reads to age the prompt cache. */
  clock: Clock;
}

/** How a delivery that did not park ends: a mailbox wake that found no mail completes its stream itself. */
type TurnEnd = 'settled' | 'empty-wake';

interface SamplingMailboxState {
  firstRequest: boolean;
}

/** A turn its worker has claimed, and so ends itself unless the worker dies. */
interface ClaimedTurn {
  turn: TurnRef;
  declaration: AgentDeclaration;
  thread: AgentThread;
  engine: ContextEngine;
  signal: AbortSignal;
  mailboxState: SamplingMailboxState;
}

/** Executes one queued turn without owning host lifecycle or agent routing. */
export class AgentTurnExecutor {
  readonly #store: ContextStore;
  readonly #streams: StreamManager;
  readonly #controlPlane: AgentControlPlane;
  readonly #mailbox: MailboxCoordinator;
  readonly #approvals: ApprovalController;
  readonly #team: Team;
  readonly #plugins: TurnPlugins;
  readonly #sandboxes: ConversationSandboxes;
  readonly #idleStop: SandboxIdleStop | undefined;
  readonly #settlement: AgentTurnExecutorOptions['settlement'];
  readonly #publishConversationStatus: AgentTurnExecutorOptions['publishConversationStatus'];
  readonly #inArchivedTree: AgentTurnExecutorOptions['inArchivedTree'];
  readonly #interruption: AgentTurnExecutorOptions['interruption'];
  readonly #titles: AgentTurnExecutorOptions['titles'];
  readonly #clock: AgentTurnExecutorOptions['clock'];

  constructor(options: AgentTurnExecutorOptions) {
    this.#store = options.store;
    this.#streams = options.streams;
    this.#controlPlane = options.controlPlane;
    this.#mailbox = options.mailbox;
    this.#approvals = options.approvals;
    this.#team = options.team;
    this.#plugins = options.plugins;
    this.#sandboxes = options.sandboxes;
    this.#idleStop = options.idleStop;
    this.#settlement = options.settlement;
    this.#publishConversationStatus = options.publishConversationStatus;
    this.#inArchivedTree = options.inArchivedTree;
    this.#interruption = options.interruption;
    this.#titles = options.titles;
    this.#clock = options.clock;
  }

  /**
   * Runs the turn, then completes every delivery that does not park, the
   * redelivery of a terminal turn included, in one admission that records
   * its settle intents. A parked turn records none: it has not settled.
   */
  async execute(turn: TurnRef, context: ConsumeContext): Promise<void> {
    if (turn.kind === 'recovery') {
      await this.#reopen(turn.streamId);
    }
    if (await this.#projectSkippedTerminalTurn(turn)) {
      await this.#settlement.complete(turn);
      return;
    }

    const turnState = { parked: false };
    await this.#mailbox.beginTurn(turn);
    try {
      const end = await this.#executeTurn(turn, {
        ...context,
        park: async () => {
          turnState.parked = true;
          await context.park();
          // A parked turn never settles through the queue, so its
          // "waiting on approval" status is published here.
          await this.#publishConversationStatus(turn);
        },
      });
      if (!turnState.parked) {
        await (end === 'empty-wake'
          ? this.#settlement.completeEmptyWake(turn)
          : this.#settlement.complete(turn));
      }
    } finally {
      await this.#mailbox.endTurn(turn, turnState);
    }
  }

  async #executeTurn(
    turn: TurnRef,
    { signal, park }: ConsumeContext,
  ): Promise<TurnEnd> {
    if (await this.#projectSkippedTerminalTurn(turn)) return 'settled';

    const { declaration, thread } = await this.#controlPlane.resolve(turn);
    // Archive interrupts a tree's queued turns; one still queued here was
    // missed by an archive cut short, and is interrupted as Stop would. Mail
    // still runs, as collaboration resumes an archived agent.
    if (turn.kind === 'message' && (await this.#inArchivedTree(thread))) {
      await this.#interruption.interruptHeld(turn);
      await this.#projectSkippedTerminalTurn(turn);
      return 'settled';
    }
    const usageHint = this.#team.guidance(
      thread.path.isRoot ? 'root' : 'subagent',
    );
    const engine = this.#engineFor(turn).set(
      ...declaration.instructions,
      ...(usageHint === undefined ? [] : [role(usageHint)]),
      verbatim(this.#team.multiAgentModeMessage),
    );

    if (
      (turn.kind === 'message' && turn.message.role === 'user') ||
      turn.kind === 'mailbox'
    ) {
      const head = (await engine.getMessages()).at(-1);
      if (this.#approvals.isPaused(head)) {
        await park();
        return 'settled';
      }
    }

    // Duplicate wakes are harmless scheduling receipts once mail is gone.
    if (turn.kind === 'mailbox' && !(await this.#mailbox.hasPending(turn))) {
      return 'empty-wake';
    }

    // The claim comes before any write, as Codex starts a turn before it
    // records its input: a turn that is still queued holds nothing in the
    // chain, so an interrupt that wins the claim's CAS records it alone, and
    // one that loses it leaves the recording to this worker. The drain comes
    // after it, so a turn that loses the claim leaves its mail pending.
    if (!(await this.#streams.claim(turn.streamId))) {
      await this.#projectSkippedTerminalTurn(turn);
      return 'settled';
    }
    const claimed = {
      turn,
      declaration,
      thread,
      engine,
      signal,
      mailboxState: { firstRequest: true },
    } satisfies ClaimedTurn;
    try {
      return await this.#executeClaimed(claimed);
    } catch (error) {
      await this.#recordUnsampledMail(claimed);
      throw error;
    }
  }

  async #executeClaimed(claimed: ClaimedTurn): Promise<TurnEnd> {
    const { turn, declaration, thread, engine, signal, mailboxState } = claimed;
    // A regenerate records no input of its own, so its mail waits for the
    // first sampling step, which drains it and records it in the chain; a
    // regenerate that ends before that step records it as it ends.
    let communications: InterAgentCommunication[] = [];
    if (turn.kind === 'mailbox') {
      communications = await this.#mailbox.drain(turn);
      // A worker that lost its lease can still drain after `#executeTurn`'s check.
      if (communications.length === 0) return 'empty-wake';
    } else if (isUserQuestion(turn)) {
      communications = await this.#mailbox.drainLeadingQueueOnly(turn);
    }
    // Claimed = genuinely running. Parked, skipped, and empty-wake turns never
    // reach this point, so they cannot flash an "active" status.
    await this.#publishConversationStatus(turn);

    // `thread` still names the previous turn as the latest until this records.
    await this.#idleStop?.cancel(thread);
    await this.#controlPlane.recordLatestTurn(turn, turn.streamId);

    // Codex records the turn's input on every exit before sampling, so a
    // turn whose setup is interrupted or fails still holds its message. A
    // setup that fails still fails the turn, so its orphan settles it, even
    // when a cancel or a session delete came first.
    const { sandbox, agentSkills, skillPrompts } = await this.#loadSkills(
      turn,
      declaration,
      signal,
    ).catch(async (error: unknown) => {
      await this.#recordFailedSetup(claimed, communications);
      throw error;
    });
    if (await this.#endedBeforeSampling(claimed, communications)) {
      return 'settled';
    }
    await this.#prepareChain(
      turn,
      engine,
      communications,
      skillPrompts.prompts,
    );
    engine.set(...agentSkills.fragments);
    const warnings = [
      ...(agentSkills.warning === undefined ? [] : [agentSkills.warning]),
      ...skillPrompts.warnings,
    ];
    const elements = await this.#elementsFor(turn);
    if (elements.length > 0) {
      engine.set(elementsFragment(elements));
    }
    const agentContext = {
      controlPlane: this.#controlPlane,
      actor: { turn, thread, declaration },
    } satisfies AgentToolContext;
    const turnContext = {
      conversation: { chatId: turn.chatId, userId: turn.userId },
      treeId: thread.treeId,
      streamId: turn.streamId,
      agentName: declaration.name,
      agentPath: thread.path.toString(),
    } satisfies TurnContext;
    const providerOptions =
      typeof declaration.providerOptions === 'function'
        ? await declaration.providerOptions(turnContext)
        : declaration.providerOptions;
    const telemetry = this.#plugins.configureTelemetry(
      turnContext,
      declaration.telemetry,
    );
    const titleModel = thread.path.isRoot
      ? declaration.title?.model
      : undefined;
    // Skips a model call for a titled session; the title's conditional write
    // is what keeps the first title and a rename.
    const titleText =
      titleModel !== undefined &&
      thread.preview !== undefined &&
      engine.chat?.title === undefined
        ? await this.#firstUserText(engine)
        : undefined;
    const agentOptions = {
      name: declaration.name,
      model: declaration.model,
      reasoning: declaration.reasoning,
      maxOutputTokens: declaration.maxOutputTokens,
      timeout: declaration.timeout,
      stopWhen: declaration.stopWhen,
      toolCallConcurrency: declaration.toolCallConcurrency,
      experimental_toolApprovalSecret:
        declaration.experimental_toolApprovalSecret,
      sandbox,
      context: engine,
      providerOptions,
      telemetry,
      runtimeContext: {
        ...this.#plugins.runtimeContext,
        zukhruf: {
          chatId: turn.chatId,
          userId: turn.userId,
          streamId: turn.streamId,
          agentName: declaration.name,
          agentPath: thread.path.toString(),
        },
      },
      prepareStepInput: () => this.#prepareStepInput(turn, mailboxState),
      experimental_toolCallers: this.#team.surface.toolCallers,
    };
    const modelTools = {
      ...(turn.kind === 'message'
        ? Object.fromEntries(
            Object.entries(turn.tools ?? {}).map(([name, definition]) => [
              name,
              tool({
                description: definition.description,
                inputSchema: jsonSchema(definition.inputSchema),
              }),
            ]),
          )
        : {}),
      ...declaration.tools,
      ...this.#team.surface.tools,
      ...this.#plugins.tools,
    };
    const toolsContext = {
      ...Object.fromEntries(
        Object.keys(modelTools).map((name) => [name, turnContext]),
      ),
      ...this.#team.contextFor(agentContext),
    };

    const abort = new AbortController();
    const turnSignal = AbortSignal.any([signal, abort.signal]);
    let writer: UIMessageStreamWriter;
    const compaction = declaration.compaction
      ? createCompaction<
          ReturnType<
            typeof agent<typeof modelTools, ZukhrufSandbox['tools']>
          >['tools']
        >(
          declaration.compaction,
          engine,
          this.#store,
          turnSignal,
          this.#clock,
          (data) =>
            writer.write({
              type: 'data-compaction',
              id: `${data.id}:${data.status}`,
              data,
            }),
        )
      : undefined;
    const { toolApproval } = declaration;
    const stream = await chat(
      agent({
        ...agentOptions,
        tools: modelTools,
        // The declaration's dynamic policy also sees injected runtime tools;
        // the call re-types it for this turn's tool set.
        toolApproval:
          typeof toolApproval === 'function'
            ? (options) => toolApproval(options)
            : toolApproval,
        prepareStep: compaction?.prepareStep,
      }),
      {
        onStream: (streamWriter) => {
          writer = streamWriter;
          for (const message of warnings) {
            writer.write({ type: 'data-warning', data: { message } });
          }
        },
        abortSignal: turnSignal,
        onStart: compaction?.onStart,
        onStepStart: compaction?.onStepStart,
        onStepEnd: compaction?.onStepEnd,
        include: compaction?.include,
        toolsContext,
        // Context drops its default smoothStream() once any transform is set.
        transform: [
          ...(declaration.transform ?? []),
          elements.length > 0 ? elementsStreamTransform : smoothStream(),
        ],
      },
    );
    if (titleModel !== undefined && titleText !== undefined) {
      this.#titles.start(
        { chatId: turn.chatId, userId: turn.userId },
        { model: titleModel, text: titleText, providerOptions, telemetry },
      );
    }
    await this.#streams.persist(stream, turn.streamId, {
      preclaimed: true,
      onCancelDetected: () => abort.abort(),
    });
    await this.#recordUnsampledMail(claimed);
    // Only persist's cancel watcher aborts `abort`: an in-process cancel also
    // aborts `signal` (the queue's local abort), so `signal` cannot tell a
    // cancel from a worker shutdown.
    if (abort.signal.aborted) {
      await this.#recordAborted(turn, engine);
    }
    if (
      turn.kind === 'recovery' ||
      (turn.kind === 'message' && turn.message.role === 'assistant')
    ) {
      await this.#reconcileTerminalContinuation(turn);
    }
    await this.#controlPlane.projectTerminal(turn, thread);
    return 'settled';
  }

  /** The text of the chain's first user message, as the session's preview reads it but uncut. */
  async #firstUserText(engine: ContextEngine): Promise<string | undefined> {
    const first = (await engine.getMessages()).find(
      (message) => message.role === 'user',
    );
    return first === undefined ? undefined : sessionText(stripReminders(first));
  }

  async #projectSkippedTerminalTurn(turn: TurnRef): Promise<boolean> {
    const status = await this.#streams.store.getStreamStatus(turn.streamId);
    if (status === 'queued' || status === 'running') return false;
    if (status === undefined || turn.kind === 'mailbox') return true;

    if (turn.kind === 'recovery' || turn.message.role === 'assistant') {
      await this.#reconcileTerminalContinuation(turn);
    }

    const { thread } = await this.#controlPlane.resolve(turn);
    if (
      thread.lastTurnId === undefined ||
      thread.lastTurnId === turn.streamId
    ) {
      await this.#controlPlane.recordLatestTurnIfCurrent(
        turn,
        turn.streamId,
        thread.lastTurnId,
      );
    }
    await this.#controlPlane.projectTerminal(turn, thread);
    return true;
  }

  async #reconcileTerminalContinuation(turn: TurnRef): Promise<void> {
    const stream = await this.#streams.store.getStream(turn.streamId);
    if (
      stream?.status !== 'completed' &&
      stream?.status !== 'failed' &&
      stream?.status !== 'cancelled'
    ) {
      return;
    }
    await this.#approvals.reconcileTerminalContinuation(
      turn,
      turn.streamId,
      stream.status,
      stream.error,
    );
  }

  async #reopen(streamId: string): Promise<void> {
    const status = await this.#streams.store.getStreamStatus(streamId);
    if (status === 'queued' || status === 'running') return;
    await this.#streams.reopen(streamId);
  }

  /**
   * Ends a claimed turn that is no longer running before it samples. A
   * cancelled one records what `#recordInterrupted` records; one whose chat
   * was deleted writes nothing. Whether the turn ended.
   */
  async #endedBeforeSampling(
    claimed: ClaimedTurn,
    communications: InterAgentCommunication[],
  ): Promise<boolean> {
    const { turn } = claimed;
    const status = await this.#streams.store.getStreamStatus(turn.streamId);
    if (status === 'running') return false;
    if (status === 'cancelled') {
      await this.#recordInterrupted(claimed, communications);
    }
    await this.#projectSkippedTerminalTurn(turn);
    return true;
  }

  /**
   * Records what a turn whose setup threw keeps before the error fails it: a
   * cancelled one what `#recordInterrupted` records, one whose chat was
   * deleted nothing, and any other its input and the answer's placeholder.
   */
  async #recordFailedSetup(
    claimed: ClaimedTurn,
    communications: InterAgentCommunication[],
  ): Promise<void> {
    const { turn, engine } = claimed;
    const status = await this.#streams.store.getStreamStatus(turn.streamId);
    if (status === undefined) return;
    if (status === 'cancelled') {
      await this.#recordInterrupted(claimed, communications);
      return;
    }
    await this.#prepareChain(turn, engine, communications, []);
  }

  /**
   * Records a turn interrupted before it sampled as Codex does: its input
   * (`core/src/tasks/admission.rs`), then what `#recordAborted` records.
   */
  async #recordInterrupted(
    claimed: ClaimedTurn,
    communications: InterAgentCommunication[],
  ): Promise<void> {
    const { turn, engine } = claimed;
    await this.#recordInput(turn, engine, communications, []);
    await this.#recordUnsampledMail(claimed);
    await this.#recordAborted(turn, engine);
  }

  /**
   * Records the waiting mail of a regenerate that is over and never sampled,
   * as the sampling step that would have drained it never runs: left pending,
   * the mail would wake the chat and call the model for a turn that was
   * stopped or that failed. It goes after what the turn recorded and before
   * an interrupted turn's marker. It cannot go before the answer's
   * placeholder: a regenerate reuses that message, which keeps its parent.
   */
  async #recordUnsampledMail({
    turn,
    engine,
    mailboxState,
  }: ClaimedTurn): Promise<void> {
    if (
      !mailboxState.firstRequest ||
      turn.kind !== 'message' ||
      turn.trigger !== 'regenerate-message'
    ) {
      return;
    }
    const communications = await this.#mailbox.drainLeadingQueueOnly(turn);
    if (communications.length === 0) return;
    engine.set(
      ...communications.map((communication) =>
        user(this.#mailboxInputMessage(communication)),
      ),
    );
    await engine.save({ branch: false });
  }

  /**
   * Ends a cancelled turn's chain as Codex does: each call it aborted gets an
   * output right after the call (`core/src/context_manager/normalize.rs`),
   * here a continuation's answered approvals that never ran settled as
   * failed, then the `<turn_aborted>` marker. The approvals settle only while
   * their message is the head, so they go before the marker.
   */
  async #recordAborted(turn: TurnRef, engine: ContextEngine): Promise<void> {
    await this.#approvals.settleFailedApprovals(
      turn,
      turn.streamId,
      'approval continuation cancelled',
    );
    await recordTurnAborted(engine);
  }

  /**
   * Record the turn's input, then one user message per `<skill>` prompt after
   * the user message, as Codex records them (`core/src/session/turn.rs`), so
   * the skills stay in history, then the answer's placeholder.
   */
  async #prepareChain(
    turn: TurnRef,
    engine: ContextEngine,
    communications: InterAgentCommunication[],
    skillPrompts: SkillPrompts['prompts'],
  ): Promise<void> {
    const skillMessages = skillPrompts.map(({ name, path, text }) =>
      user({
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text }],
        metadata: {
          skillInstructions: { name, path },
          ...contentKindMetadata(
            ModelOnlyContentKind.selectedSkillInstructions,
          ),
        },
      }),
    );
    await this.#recordInput(turn, engine, communications, [
      ...skillMessages,
      assistant({ id: turn.streamId, role: 'assistant', parts: [] }),
    ]);
  }

  /** Record the turn's input, followed by `after`; a continuation records its answer's head alone. */
  async #recordInput(
    turn: TurnRef,
    engine: ContextEngine,
    communications: InterAgentCommunication[],
    after: MessageFragment[],
  ): Promise<void> {
    const mail = communications.map((communication) =>
      user(this.#mailboxInputMessage(communication)),
    );
    if (turn.kind === 'message') {
      if (turn.message.role === 'assistant') {
        await engine.continue(assistant(turn.message));
      } else if (turn.trigger === 'regenerate-message') {
        await engine.rewind(turn.message.id);
        if (after.length > 0) {
          engine.set(...after);
          await engine.save({ branch: false });
        }
      } else {
        engine.set(...mail, user(turn.message), ...after);
        await engine.save({ branch: true });
      }
    } else if (turn.kind === 'mailbox') {
      engine.set(...mail, ...after);
      await engine.save({ branch: true });
    }
  }

  async #prepareStepInput(
    turn: TurnRef,
    state: SamplingMailboxState,
  ): Promise<Array<UIMessage & { role: 'user' }> | undefined> {
    const communications =
      turn.kind === 'message' &&
      turn.message.role === 'user' &&
      state.firstRequest
        ? await this.#mailbox.drainLeadingQueueOnly(turn)
        : await this.#mailbox.drain(turn);
    state.firstRequest = false;
    return communications.length === 0
      ? undefined
      : communications.map((communication) =>
          this.#mailboxInputMessage(communication),
        );
  }

  /**
   * Resolve the interactive-element catalog for this turn and keep the
   * chat's durable snapshot current. A `message` turn carrying an `elements`
   * key is authoritative (an empty array clears the snapshot); every other
   * turn — recovery and mailbox included — renders with the stored snapshot,
   * so re-executions see the same catalog as the turn they replay.
   */
  async #elementsFor(turn: TurnRef): Promise<ElementDescriptor[]> {
    if (turn.kind === 'message' && turn.elements !== undefined) {
      const declared = turn.elements;
      await this.#store.updateChat(turn.chatId, ({ metadata }) => {
        const zukhruf = isRecord(metadata?.zukhruf) ? metadata.zukhruf : {};
        if (isDeepStrictEqual(zukhruf.elements, declared)) return undefined;
        return {
          metadata: {
            ...metadata,
            zukhruf: { ...zukhruf, elements: declared },
          },
        };
      });
      return declared;
    }
    const chat = await this.#store.getChat(turn.chatId);
    return readElements(chat?.metadata) ?? [];
  }

  /** The turn's sandbox, the agent's skills, and the skills the user's message mentions, read for injection. */
  async #loadSkills(
    turn: TurnRef,
    declaration: AgentDeclaration,
    signal: AbortSignal,
  ): Promise<{
    sandbox: ZukhrufSandbox;
    agentSkills: AgentSkills;
    skillPrompts: SkillPrompts;
  }> {
    const sandbox = await this.#sandboxes.acquire(declaration, {
      chatId: turn.chatId,
      userId: turn.userId,
    });
    const agentSkills = await this.#skillsFor(
      turn,
      declaration.name,
      sandbox,
      signal,
    );
    const mentioned =
      turn.kind === 'message' &&
      turn.message.role === 'user' &&
      !this.#controlPlane.isSpawnTask(turn, turn.message)
        ? collectExplicitSkillMentions(
            turn.message.parts.flatMap((part) =>
              part.type === 'text' ? [part.text] : [],
            ),
            agentSkills.available,
          )
        : [];
    return {
      sandbox,
      agentSkills,
      skillPrompts: await loadSkillPrompts(agentSkills, mentioned, sandbox),
    };
  }

  async #skillsFor(
    turn: TurnRef,
    agentName: string,
    sandbox: ZukhrufSandbox,
    signal: AbortSignal,
  ): Promise<AgentSkills> {
    const chat = await this.#store.getChat(turn.chatId);
    const existing = readSkills(chat?.metadata);
    if (existing !== undefined)
      return this.#withPluginSkills(existing, agentName, sandbox);
    if (sandbox.workingDirectory === undefined) {
      return this.#withPluginSkills([], agentName, sandbox);
    }

    let available: readonly AvailableSkill[] = await discoverAgentSkills(
      sandbox,
      signal,
    );
    await this.#store.updateChat(turn.chatId, ({ metadata }) => {
      const persisted = readSkills(metadata);
      if (persisted !== undefined) {
        available = persisted;
        return undefined;
      }

      const zukhruf = isRecord(metadata?.zukhruf) ? metadata.zukhruf : {};
      return {
        metadata: {
          ...metadata,
          zukhruf: { ...zukhruf, skills: available },
        },
      };
    });
    return this.#withPluginSkills(available, agentName, sandbox);
  }

  async #withPluginSkills(
    available: readonly AvailableSkill[],
    agentName: string,
    sandbox: ZukhrufSandbox,
  ): Promise<AgentSkills> {
    const pluginSkills = this.#plugins.skillsByAgent.get(agentName);
    if (!pluginSkills || pluginSkills.available.length === 0) {
      return createAgentSkills(available, []);
    }
    if (sandbox.workingDirectory === undefined) {
      throw new Error(
        'AgentRuntime: plugin skills require a sandbox workingDirectory',
      );
    }
    const workingDirectory = sandbox.workingDirectory;
    const names = new Set(available.map(({ name }) => name));
    const duplicate = pluginSkills.available.find(({ name }) =>
      names.has(name),
    );
    if (duplicate) {
      throw new Error(`AgentRuntime: duplicate skill "${duplicate.name}"`);
    }
    await Promise.all(
      pluginSkills.files.map(({ path: relativePath, content }) =>
        sandbox.sandbox.writeBinaryFile({
          path: path.posix.join(workingDirectory, relativePath),
          content,
        }),
      ),
    );
    return createAgentSkills(available, pluginSkills.available);
  }

  #engineFor({ chatId, userId }: ConversationId): ContextEngine {
    return new ContextEngine({ store: this.#store, chatId, userId });
  }

  #mailboxInputMessage(
    communication: InterAgentCommunication,
  ): UIMessage & { role: 'user' } {
    return {
      id: crypto.randomUUID(),
      role: 'user',
      parts: [
        {
          type: 'text',
          text: this.#renderInterAgentCommunication(communication),
        },
      ],
      metadata: {
        interAgentCommunication: communication,
        ...contentKindMetadata(ModelOnlyContentKind.interAgentMessage),
      },
    };
  }

  #renderInterAgentCommunication(
    communication: InterAgentCommunication,
  ): string {
    const recipientPath = communication.metadata?.recipientPath;
    const authorPath = communication.metadata?.authorPath;
    const taskName =
      typeof recipientPath === 'string'
        ? recipientPath
        : communication.recipient.chatId;
    const sender =
      typeof authorPath === 'string' ? authorPath : communication.author.chatId;
    return `Message Type: ${communication.type}\nTask name: ${taskName}\nSender: ${sender}\nPayload:\n${communication.content}`;
  }
}

function readElements(
  metadata: Record<string, unknown> | undefined,
): ElementDescriptor[] | undefined {
  const zukhruf = metadata?.zukhruf;
  if (!isRecord(zukhruf) || !Object.hasOwn(zukhruf, 'elements')) {
    return undefined;
  }
  const parsed = elementsSchema.safeParse(zukhruf.elements);
  if (!parsed.success || parsed.data === undefined) {
    throw new Error('AgentRuntime: stored element catalog is invalid');
  }
  return parsed.data;
}

function readSkills(
  metadata: Record<string, unknown> | undefined,
): readonly AvailableSkill[] | undefined {
  const zukhruf = metadata?.zukhruf;
  if (!isRecord(zukhruf) || !Object.hasOwn(zukhruf, 'skills')) {
    return undefined;
  }
  if (!Array.isArray(zukhruf.skills) || !zukhruf.skills.every(isSkill)) {
    throw new Error('AgentRuntime: stored skill catalog is invalid');
  }
  return zukhruf.skills;
}

function isSkill(value: unknown): value is AvailableSkill {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.description === 'string' &&
    typeof value.path === 'string'
  );
}
