import { type AgentStorage, defineStack } from '@deepagents/agent';

/** Each participant runs on its own storage, whose queue only its runtime consumes. */
export default function participantStack(storage: AgentStorage) {
  return defineStack(async () => ({ storage, clock: globalThis }));
}
