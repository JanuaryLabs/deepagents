import { PostgresDatabase } from '@zukhruf/database/postgres';
import { NodePostgresQueryable } from '@zukhruf/sql/pg';
import { quoteIdentifier } from '@zukhruf/sql/postgres';
import { type UIMessage, isTextUIPart } from 'ai';
import type { Channel } from 'eve/channels';
import type { SessionSendOptions } from 'eve/sessions';
import type { ToolContext } from 'eve/tools';
import { once } from 'node:events';
import type pg from 'pg';

import type { AgentThread } from '@deepagents/sessions';
import {
  type AgentActor,
  AgentThreadLimitError,
  type InterAgentCommunicationType,
  InterAgentCommunicationTypes,
  type ListedAgent,
  type ListedAgentStatus,
  type MailboxStore,
  type SpawnAgentInput,
  type SpawnAgentOutput,
  type TeamControl,
  createInterAgentCommunication,
} from '@deepagents/team';

import type { SessionMirror } from '../mirror/index.ts';
import { notifyTeamMail, teamMailChannel } from '../mirror/team-mail.ts';
import { type TeamChannelTarget, teamAddress } from './team-channel.ts';
import { renderInterAgentCommunication } from './team-mail-envelope.ts';

type SessionHistoryMessage = NonNullable<SessionSendOptions['history']>[number];

export interface EveTeamControlOptions {
  /** A host pool on the mirror's database: the mailbox and each wait's `LISTEN` connection. Never ended here. */
  readonly pool: pg.Pool;
  readonly mirror: SessionMirror;
  /** On the mirror's schema, where the mirror puts each child's final answer. */
  readonly mailbox: MailboxStore<'postgres'>;
  /** The `teamChannel` the agent's `channels/` holds. */
  readonly channel: Channel<undefined, TeamChannelTarget>;
  /** The calling tool's eve context: its session, its call and `ctx.to`. */
  readonly tool: ToolContext;
  /** Codex `max_concurrent_threads_per_session`, the root included. */
  readonly maxConcurrentThreads: number;
  /** The mirror's schema. Default: `public`. */
  readonly schema?: string;
}

/**
 * The six Codex verbs on eve, for one tool call (ADR 0009): a child is a
 * detached root session on the team channel, lineage and status are the
 * mirror's, and mail is the team's `MailboxStore`, woken by NOTIFY.
 */
export function eveTeamControl(options: EveTeamControlOptions): TeamControl {
  const { mirror, mailbox, tool } = options;
  const database = new PostgresDatabase(
    new NodePostgresQueryable(options.pool),
    { schema: options.schema ?? 'public' },
  );
  const send = (
    target: TeamChannelTarget,
    message: string,
    history?: readonly SessionHistoryMessage[],
  ) =>
    tool.to(options.channel, target).send(message, {
      auth: tool.session.auth.current,
      idempotencyKey: `${tool.session.id}:${tool.callId}`,
      ...(history === undefined ? {} : { history }),
    });

  const member = async (actor: AgentActor, target: string) => {
    const path = actor.thread.path.resolve(target);
    return (await mirror.members(actor.thread)).find((thread) =>
      thread.path.equals(path),
    );
  };

  const resolve = async (actor: AgentActor, target: string) => {
    const found = await member(actor, target);
    if (found === undefined) {
      throw new Error(
        `agent path "${actor.thread.path.resolve(target).toString()}" does not exist in this tree`,
      );
    }
    return found;
  };

  const listed = async (
    actor: AgentActor,
    thread: AgentThread,
  ): Promise<ListedAgent> => ({
    agent_name: thread.path.toString(),
    agent_status:
      thread.conversation.chatId === actor.thread.conversation.chatId
        ? 'running'
        : await listedStatus(mirror, thread),
  });

  const deliver = async (
    actor: AgentActor,
    input: { target: string; message: string },
    type: InterAgentCommunicationType,
  ): Promise<{ target: string }> => {
    const target = await resolve(actor, input.target);
    const communication = createInterAgentCommunication({
      type,
      author: actor.thread.conversation,
      recipient: target.conversation,
      content: input.message,
      metadata: {
        authorPath: actor.thread.path.toString(),
        recipientPath: target.path.toString(),
      },
    });
    if (type === InterAgentCommunicationTypes.NewTask) {
      if (target.path.isRoot) {
        throw new Error("Follow-up tasks can't target the root agent");
      }
      await send(
        { kind: 'followup', address: teamAddress(target.treeId, target.path) },
        renderInterAgentCommunication(communication),
      );
    } else {
      await mailbox.provision();
      await database.transaction(async (tx) => {
        await mailbox.bind(tx).enqueue(communication);
        await notifyTeamMail(tx, target.conversation);
      });
    }
    return { target: target.path.toString() };
  };

  return {
    async spawn(
      actor: AgentActor,
      input: SpawnAgentInput,
    ): Promise<SpawnAgentOutput> {
      const declaration = (actor.declaration.subagents ?? []).find(
        (subagent) => subagent.name === input.agentType,
      );
      if (declaration === undefined) {
        throw new Error(
          `spawn_agent: agent type "${input.agentType}" is not a subagent of "${actor.declaration.name}"`,
        );
      }
      let path;
      try {
        path = actor.thread.path.resolve(input.taskName);
      } catch (error) {
        throw new Error(
          `spawn_agent: ${Error.isError(error) ? error.message : String(error)}`,
          { cause: error },
        );
      }
      if ((await member(actor, input.taskName)) !== undefined) {
        throw new Error(
          `spawn_agent: agent path "${path.toString()}" already exists`,
        );
      }
      const history =
        input.forkTurns === 'all'
          ? forkedHistory(
              (await mirror.read(actor.thread.conversation)).messages,
            )
          : undefined;
      try {
        await send(
          {
            kind: 'spawn',
            address: teamAddress(actor.thread.treeId, path),
            parentSessionId: tool.session.id,
            taskName: input.taskName,
            declarationName: declaration.name,
            residentLimit: options.maxConcurrentThreads - 1,
          },
          input.message,
          history,
        );
      } catch (error) {
        if (error instanceof AgentThreadLimitError) {
          throw new Error('collab spawn failed: agent thread limit reached', {
            cause: error,
          });
        }
        throw error;
      }
      return { task_name: path.toString() };
    },

    sendMessage: (actor, input) =>
      deliver(actor, input, InterAgentCommunicationTypes.Message),

    followupTask: (actor, input) =>
      deliver(actor, input, InterAgentCommunicationTypes.NewTask),

    async listAgents(actor, pathPrefix) {
      const prefix =
        pathPrefix !== undefined && pathPrefix !== ''
          ? actor.thread.path.resolve(pathPrefix)
          : undefined;
      const agents: ListedAgent[] = [];
      for (const thread of await mirror.members(actor.thread)) {
        if (prefix && !prefix.contains(thread.path)) continue;
        agents.push(await listed(actor, thread));
      }
      agents.sort((left, right) =>
        left.agent_name.localeCompare(right.agent_name),
      );
      return { agents };
    },

    async interruptAgent(actor, input) {
      const target = await member(actor, input.target);
      if (target === undefined) return { previous_status: 'not_found' };
      if (target.path.isRoot) throw new Error('root is not a spawned agent');
      if (target.path.equals(actor.thread.path)) {
        throw new Error(
          'an agent cannot interrupt itself; return your result and let the parent interrupt you if needed',
        );
      }
      const previous = await listedStatus(mirror, target);
      if (previous === 'running') {
        await send(
          {
            kind: 'interrupt',
            address: teamAddress(target.treeId, target.path),
          },
          'interrupt_agent',
        );
      }
      return { previous_status: previous };
    },

    async waitForMailbox(actor, { timeoutMs, signal }) {
      const recipient = actor.thread.conversation;
      const channel = teamMailChannel(database.schema);
      const listener = await options.pool.connect();
      const mail = Promise.withResolvers<true>();
      const onNotification = (notification: pg.Notification) => {
        if (
          notification.channel === channel &&
          notification.payload === recipient.chatId
        ) {
          mail.resolve(true);
        }
      };
      listener.on('notification', onNotification);
      using listening = new DisposableStack();
      // Destroyed, not returned: a pooled connection must not keep listening.
      listening.defer(() => {
        listener.off('notification', onNotification);
        listener.release(true);
      });
      // LISTEN before the read (race 2): mail that commits after the read
      // notifies this connection, so the wait never sleeps past it.
      await listener.query(`LISTEN ${quoteIdentifier(channel)}`);
      if (await mailbox.hasPending(recipient)) return true;
      const timeout = AbortSignal.timeout(timeoutMs);
      const stop =
        signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
      const received = await Promise.race([
        mail.promise,
        once(stop, 'abort').then(() => false as const),
      ]);
      signal?.throwIfAborted();
      return received;
    },
  };
}

/** A member's status, as the old engine's projector lists it, from the mirror's read. */
async function listedStatus(
  mirror: SessionMirror,
  thread: AgentThread,
): Promise<ListedAgentStatus> {
  const read = await mirror.read(thread.conversation);
  const last = read.turns.at(-1);
  if (read.status.type === 'active') return 'running';
  switch (last?.status) {
    case undefined:
      return 'pending_init';
    case 'inProgress':
      return 'running';
    case 'completed': {
      const head = read.messages.at(-1);
      return {
        completed:
          head?.role === 'assistant' ? messageText(head) || null : null,
      };
    }
    case 'failed':
      return {
        errored:
          last.error === undefined || last.error === ''
            ? 'Agent turn failed.'
            : last.error,
      };
    case 'interrupted':
      return 'interrupted';
  }
}

/** The parent's history as eve seeds it: the text of each message. */
function forkedHistory(
  messages: readonly UIMessage[],
): SessionHistoryMessage[] {
  return messages.flatMap((message): SessionHistoryMessage[] => {
    const text = messageText(message);
    if (text === '') return [];
    if (message.role === 'user') return [{ role: 'user', text }];
    if (message.role === 'assistant') return [{ role: 'assistant', text }];
    return [];
  });
}

function messageText(message: UIMessage): string {
  return message.parts
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('\n')
    .trim();
}
