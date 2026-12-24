import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { it } from 'vitest';

// Importing the package loads thousands of modules, which takes several
// seconds cold and more on a busy CI runner, so the budget is the repo's 60 s.
it('loads the production JSX artifact with the React production runtime', async ({
  signal,
}) => {
  const source = await readFile(
    resolve(import.meta.dirname, '../dist/index.js'),
    'utf8',
  );
  assert.match(source, /react\/jsx-runtime/);
  assert.doesNotMatch(source, /react\/jsx-dev-runtime|\bjsxDEV\b/);

  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      "await import('@deepagents/react-genai')",
    ],
    {
      cwd: import.meta.dirname,
      env: { ...process.env, NODE_ENV: 'production' },
      signal,
      stdio: 'inherit',
    },
  );
  assert.deepEqual(await once(child, 'close'), [0, null]);
}, 60_000);
