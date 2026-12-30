import { TemporaryFiles } from '@zukhruf/fs';
import { Command } from '@zukhruf/process';
import assert from 'node:assert/strict';
import { mkdir, readdir, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { standInClaude } from './stand-in-claude.ts';

/** Prints the folder of the mod that Claude Code is started with. */
const HOST = `
  import { createClaudeCode } from '@deepagents/providers/claude-code';

  const claudeCode = createClaudeCode({ clock: globalThis });
  const { content } = await claudeCode('claude-haiku-5-5').doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'a' }] }],
    maxOutputTokens: 4096,
    responseFormat: { type: 'json', schema: { type: 'object' } },
    providerOptions: { anthropic: { effort: 'low' } },
    headers: { 'user-agent': 'test' },
  });
  process.stdout.write(content[0].text);
`;

/** The stdout of a program that must succeed. */
async function run(
  file: string,
  args: readonly string[],
  { cwd, env }: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) {
  const { exitCode, stdout, stderr } = await new Command(file, args, {
    cwd,
    env,
    clock: globalThis,
  }).run();
  assert.equal(exitCode, 0, stderr);
  return stdout;
}

// ADR 0005: the mod is a folder beside dist/, so only the packed package shows
// that npm ships it and that the built file finds it.
test('the packed package starts Claude Code with the mod that it ships, and ships nothing else of it', async () => {
  const project = dirname(
    fileURLToPath(import.meta.resolve('@deepagents/providers/package.json')),
  );
  await using claude = await standInClaude(
    `return answer(process.argv[process.argv.indexOf('--plugin-dir') + 1]);`,
  );
  await using host = await new TemporaryFiles().directory('providers-host-', {
    files: { 'host.mjs': HOST },
  });
  const installed = join(host.path, 'node_modules/@deepagents/providers');
  await mkdir(installed, { recursive: true });
  const tarball = await run(
    'npm',
    ['pack', '--ignore-scripts', `--pack-destination=${host.path}`],
    { cwd: project, env: process.env },
  );
  await run(
    'tar',
    ['-xzf', tarball.trim(), '-C', installed, '--strip-components=1'],
    {
      cwd: host.path,
      env: process.env,
    },
  );
  // The dependencies are the ones of this checkout.
  await symlink(
    join(project, '../../node_modules'),
    join(installed, 'node_modules'),
  );

  const mod = await run(process.execPath, ['host.mjs'], {
    cwd: host.path,
    env: claude.env,
  });

  assert.equal(mod, join(installed, 'claude-code-mod/'));
  const shipped = await readdir(mod, { recursive: true, withFileTypes: true });
  assert.deepEqual(
    shipped
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .toSorted(),
    ['hooks.json', 'plugin.json', 'register.ts'],
  );
});
