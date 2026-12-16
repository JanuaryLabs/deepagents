import { EmbeddedAgentStorage, defineStack } from '@deepagents/agent';
import { Team } from '@deepagents/team';

export default defineStack(async (resources) => {
  await EmbeddedAgentStorage.install({ directory: import.meta.dirname });
  return {
    storage: resources.use(
      await EmbeddedAgentStorage.open({ directory: import.meta.dirname }),
    ),
    clock: globalThis,
    multiAgent: Team.codex({ multiAgentMode: 'proactive' }),
  };
});
