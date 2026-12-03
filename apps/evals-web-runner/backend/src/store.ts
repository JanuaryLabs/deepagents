import { open } from '@zukhruf/sqlite-open';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { RunStore } from '@deepagents/evals/store';

mkdirSync(dirname(process.env.EVALS_DB_PATH), { recursive: true });
const database = open(process.env.EVALS_DB_PATH);
RunStore.declaration.apply(database, { rows: 'keep' });
const store = new RunStore(database);
export default store;

export interface AppBindings {
  Variables: {
    store: RunStore;
  };
}
