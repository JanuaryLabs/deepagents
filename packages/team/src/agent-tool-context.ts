import type { AgentActor, TeamControl } from './team-control.ts';

export type AgentToolContext = {
  controlPlane: TeamControl;
  actor: AgentActor;
};
