import { defineDynamic } from 'eve/models';

import { codex } from '@deepagents/providers/codex';

/** Codex on the machine's ChatGPT login (`codex login`), resolved per model call; Codex's catalog gives gpt-5.5 a 272k window. */
export const model = defineDynamic(() => ({
  model: codex('gpt-5.5'),
  modelContextWindowTokens: 272_000,
}));
