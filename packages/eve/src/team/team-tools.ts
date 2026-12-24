import { type ToolSet, asSchema } from 'ai';
import type { DynamicSentinel } from 'eve';
import type { Channel } from 'eve/channels';
import { type DynamicToolResult, defineDynamic, defineTool } from 'eve/tools';
import type pg from 'pg';
import { z } from 'zod';

import { AgentThread } from '@deepagents/sessions';
import type {
  AgentActor,
  AgentToolContext,
  PostgresMailboxStore,
  Spawning,
  TeamControl,
} from '@deepagents/team';

import { type SessionMirror, agentTurnId } from '../mirror/index.ts';
import { eveTeamControl } from './eve-team-control.ts';
import type { TeamChannelTarget } from './team-channel.ts';
import type { TeamProfiles } from './team-profiles.ts';

const jsonObject = z.record(z.string(), z.json());

export interface TeamToolsOptions<TOOLS extends ToolSet & Spawning['tools']> {
  /** The `teamChannel` the agent's `channels/` holds. */
  readonly channel: Channel<undefined, TeamChannelTarget>;
  /** A host pool on the mirror's database. Never ended here. */
  readonly pool: pg.Pool;
  /** Opened on each call, so `eve build` loads the tools without a database. */
  readonly mirror: () => Promise<SessionMirror>;
  /** On the mirror's schema; opened on each call, as `mirror` is. */
  readonly mailbox: () => Promise<PostgresMailboxStore>;
  /** The team and its agent types: each agent's `spawn_agent` offers its own profile's subagents. */
  readonly profiles: TeamProfiles<TOOLS>;
  /** The mirror's schema. Default: `public`. */
  readonly schema?: string;
}

/**
 * The team's tools as one eve dynamic, for an `agent/tools/` file
 * (`export default tools`). Each model call offers them as the agent of its
 * session, whose profile names the agent types `spawn_agent` offers, and each
 * call acts as that agent, as the mirror holds its thread, through
 * `eveTeamControl`.
 */
export function teamTools<TOOLS extends ToolSet & Spawning['tools']>(
  options: TeamToolsOptions<TOOLS>,
): DynamicSentinel<DynamicToolResult> {
  const { team } = options.profiles;
  const collaborations = Object.entries<ToolSet[string]>(team.tools).map(
    ([name, collaboration]) => {
      const execute = collaboration.execute;
      if (execute === undefined) {
        throw new Error(`the team's "${name}" tool has no execute`);
      }
      const schema = asSchema(collaboration.inputSchema);
      const { jsonSchema } = schema;
      if ('then' in jsonSchema) {
        throw new Error(`the team's "${name}" tool has an asynchronous schema`);
      }
      return {
        name,
        collaboration,
        execute,
        schema,
        inputSchema: jsonObject.parse(jsonSchema),
      };
    },
  );
  return defineDynamic(async (ctx) => {
    const profile = await options.profiles.resolve(ctx);
    const declaration: AgentActor['declaration'] = {
      name: profile.name,
      subagents: (profile.subagents ?? []).map((name) => {
        const { description } = options.profiles.get(name);
        return description === undefined ? { name } : { name, description };
      }),
    };
    return Object.fromEntries(
      collaborations.map(
        ({ name, collaboration, execute, schema, inputSchema }) => [
          name,
          defineTool({
            description: describe(collaboration, declaration),
            inputSchema,
            async execute(raw, tool) {
              const parsed = await schema.validate?.(raw);
              if (parsed !== undefined && !parsed.success) throw parsed.error;
              const input: unknown = parsed === undefined ? raw : parsed.value;
              const mirror = await options.mirror();
              const thread = await mirror.thread(tool.session.id);
              const actor: AgentActor = {
                turn: {
                  streamId: agentTurnId(
                    thread.conversation,
                    tool.session.id,
                    tool.session.turn.id,
                  ),
                },
                thread,
                declaration,
              };
              const context: AgentToolContext = {
                actor,
                controlPlane: eveTeamControl({
                  pool: options.pool,
                  mirror,
                  mailbox: await options.mailbox(),
                  channel: options.channel,
                  tool,
                  maxConcurrentThreads: team.maxConcurrentThreads,
                  ...(options.schema === undefined
                    ? {}
                    : { schema: options.schema }),
                }),
              };
              const output: unknown = await execute(input, {
                toolCallId: tool.callId,
                messages: [...tool.messages],
                abortSignal: tool.abortSignal,
                context,
              });
              return output;
            },
          }),
        ],
      ),
    );
  });
}

/** A collaboration tool's description; one that reads its context reads only the agent types the actor's profile offers. */
function describe(
  collaboration: ToolSet[string],
  declaration: AgentActor['declaration'],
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
      declaration,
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
