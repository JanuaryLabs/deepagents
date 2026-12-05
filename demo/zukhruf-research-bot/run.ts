import { AgentRuntime } from '@deepagents/agent';

import declaration from './agent.ts';

const runtime = new AgentRuntime(declaration);

export default runtime;
