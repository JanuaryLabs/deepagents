import type { AgentThread } from '@deepagents/sessions';

import type { ForkTurns } from './fork-turns.ts';
import type { ListedAgent, ListedAgentStatus } from './listed-agent.ts';

/** The agent that calls a team verb: its turn, thread and declaration, as the team sees them. */
export interface AgentActor {
  turn: { streamId: string };
  thread: AgentThread;
  declaration: {
    name: string;
    /** The agent types `spawn_agent` offers. */
    subagents?: readonly { name: string; description?: string }[];
  };
}

export interface SpawnAgentInput {
  agentType: string;
  taskName: string;
  message: string;
  forkTurns: ForkTurns;
}

export interface SpawnAgentOutput {
  task_name: string;
}

/** The six Codex collaboration verbs the team tools call; an engine implements them. */
export interface TeamControl {
  spawn(actor: AgentActor, input: SpawnAgentInput): Promise<SpawnAgentOutput>;
  sendMessage(
    actor: AgentActor,
    input: { target: string; message: string },
  ): Promise<{ target: string }>;
  followupTask(
    actor: AgentActor,
    input: { target: string; message: string },
  ): Promise<{ target: string }>;
  listAgents(
    actor: AgentActor,
    pathPrefix?: string,
  ): Promise<{ agents: ListedAgent[] }>;
  interruptAgent(
    actor: AgentActor,
    input: { target: string },
  ): Promise<{ previous_status: ListedAgentStatus }>;
  waitForMailbox(
    actor: AgentActor,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<boolean>;
}
