import { type ToolSet, asSchema } from 'ai';
import type { Channel } from 'eve/channels';
import { type ToolDefinition, defineTool } from 'eve/tools';
import type pg from 'pg';
import { z } from 'zod';

import { AgentThread } from '@deepagents/sessions';
import type {
  AgentActor,
  AgentToolContext,
  PostgresMailboxStore,
  Spawning,
  Team,
  TeamControl,
} from '@deepagents/team';

import { type SessionMirror, agentTurnId } from '../mirror/index.ts';
import { eveTeamControl } from './eve-team-control.ts';
import type { TeamChannelTarget } from './team-channel.ts';

const jsonObject = z.record(z.string(), z.json());

export interface TeamToolsOptions<TOOLS extends ToolSet & Spawning['tools']> {
  readonly team: Team<TOOLS>;
  /** The `teamChannel` the agent's `channels/` holds. */
  readonly channel: Channel<undefined, TeamChannelTarget>;
  /** A host pool on the mirror's database. Never ended here. */
  readonly pool: pg.Pool;
  /** Opened on each call, so `eve build` loads the tools without a database. */
  readonly mirror: () => Promise<SessionMirror>;
  /** On the mirror's schema; opened on each call, as `mirror` is. */
  readonly mailbox: () => Promise<PostgresMailboxStore>;
  /** The agent types `spawn_agent` offers every agent of the tree. */
  readonly subagents: readonly { name: string; description?: string }[];
  /** The mirror's schema. Default: `public`. */
  readonly schema?: string;
}

/**
 * The team's tools as eve tools, one per name, for the agent's `tools/`
 * files (`export default tools.spawn_agent`). Each call acts as the agent of
 * its session, as the mirror holds its thread, through `eveTeamControl`.
 */
export function teamTools<TOOLS extends ToolSet & Spawning['tools']>(
  options: TeamToolsOptions<TOOLS>,
): { readonly [NAME in keyof TOOLS]: ToolDefinition } {
  const tools: Record<string, ToolDefinition> = {};
  for (const [name, collaboration] of Object.entries(options.team.tools)) {
    const execute = collaboration.execute;
    if (execute === undefined) {
      throw new Error(`the team's "${name}" tool has no execute`);
    }
    const schema = asSchema(collaboration.inputSchema);
    const { jsonSchema } = schema;
    if ('then' in jsonSchema) {
      throw new Error(`the team's "${name}" tool has an asynchronous schema`);
    }
    Object.assign(tools, {
      [name]: defineTool({
        description: describe(collaboration, options.subagents),
        inputSchema: jsonObject.parse(jsonSchema),
        async execute(raw, ctx) {
          const parsed = await schema.validate?.(raw);
          if (parsed !== undefined && !parsed.success) throw parsed.error;
          const input = parsed === undefined ? raw : parsed.value;
          const mirror = await options.mirror();
          const thread = await mirror.thread(ctx.session.id);
          const actor: AgentActor = {
            turn: {
              streamId: agentTurnId(
                thread.conversation,
                ctx.session.id,
                ctx.session.turn.id,
              ),
            },
            thread,
            declaration: {
              name: thread.declarationName,
              subagents: options.subagents,
            },
          };
          const context: AgentToolContext = {
            actor,
            controlPlane: eveTeamControl({
              pool: options.pool,
              mirror,
              mailbox: await options.mailbox(),
              channel: options.channel,
              tool: ctx,
              maxConcurrentThreads: options.team.maxConcurrentThreads,
              ...(options.schema === undefined
                ? {}
                : { schema: options.schema }),
            }),
          };
          return execute(input, {
            toolCallId: ctx.callId,
            messages: [...ctx.messages],
            abortSignal: ctx.abortSignal,
            context,
          });
        },
      }),
    });
  }
  if (!definesEvery(options.team.tools, tools)) {
    throw new Error('a team tool has no eve definition');
  }
  return tools;
}

/** Whether `defined` holds an eve tool for every tool of `tools`. */
function definesEvery<TOOLS extends ToolSet>(
  tools: TOOLS,
  defined: Record<string, ToolDefinition>,
): defined is { readonly [NAME in keyof TOOLS]: ToolDefinition } {
  return Object.keys(tools).every((name) => Object.hasOwn(defined, name));
}

/** A collaboration tool's description; one that reads its context reads only the offered agent types, which are static here. */
function describe(
  collaboration: ToolSet[string],
  subagents: TeamToolsOptions<Spawning['tools']>['subagents'],
): string {
  const { description } = collaboration;
  if (typeof description !== 'function') return description ?? '';
  const describing: AgentToolContext = {
    actor: {
      turn: { streamId: 'description' },
      thread: AgentThread.root(
        { chatId: 'description', userId: 'description' },
        'description',
      ),
      declaration: { name: 'description', subagents },
    },
    controlPlane: refusing,
  };
  return description({ context: describing });
}

const refuse = () =>
  Promise.reject(new Error('a tool description acts on no agent'));

/** The control a description's context holds: a description never calls a verb. */
const refusing: TeamControl = {
  spawn: refuse,
  sendMessage: refuse,
  followupTask: refuse,
  listAgents: refuse,
  interruptAgent: refuse,
  waitForMailbox: refuse,
};
