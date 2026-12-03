import { fromPglite } from 'pg-boss';

import {
  EmbeddedAgentStorage,
  defineStack,
} from '@deepagents/experimental/zukhruf';
import {
  type ScheduledTaskTransaction,
  ScheduledTasks,
  schedulesCapabilities,
} from '@deepagents/experimental/zukhruf/schedules';

export default defineStack(async (resources) => {
  await EmbeddedAgentStorage.install({ directory: import.meta.dirname });
  const storage = resources.use(
    await EmbeddedAgentStorage.open({ directory: import.meta.dirname }),
  );
  const transaction: ScheduledTaskTransaction = (operation) =>
    storage.queueDatabase.transaction((pgliteTransaction) =>
      operation(fromPglite(pgliteTransaction)),
    );
  await ScheduledTasks.install({ boss: storage.boss, transaction });
  return {
    storage,
    clock: globalThis,
    bindings: [
      schedulesCapabilities.boss.bind(storage.boss),
      schedulesCapabilities.transaction.bind(transaction),
    ],
  };
});
