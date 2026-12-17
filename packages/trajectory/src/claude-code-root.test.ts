import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';

import { claudeCodeRoot } from '@deepagents/trajectory';
import { claudeCodeRoot as claudeCodeRootFromSubpath } from '@deepagents/trajectory/root';

void test.each(
  [
    {
      name: 'no CLAUDE_CONFIG_DIR',
      env: { HOME: '/home/ada' },
      root: '/home/ada/.claude',
    },
    {
      name: 'an empty CLAUDE_CONFIG_DIR',
      env: { CLAUDE_CONFIG_DIR: '', HOME: '/home/ada' },
      root: '/home/ada/.claude',
    },
    {
      name: 'a HOME with a trailing slash',
      env: { HOME: '/home/ada/' },
      root: '/home/ada/.claude',
    },
  ],
  ({ name, env, root }) =>
    test(`${name} opens .claude in HOME`, () => {
      assert.equal(claudeCodeRoot(env), root);
    }),
);

void test.each(
  [
    { name: 'an absolute CLAUDE_CONFIG_DIR', dir: '/srv/claude' },
    { name: 'a CLAUDE_CONFIG_DIR with a trailing slash', dir: '/srv/claude/' },
    { name: 'a relative CLAUDE_CONFIG_DIR', dir: 'config/claude' },
  ],
  ({ name, dir }) =>
    test(`${name} is the root as given`, () => {
      const env = { CLAUDE_CONFIG_DIR: dir, HOME: '/home/ada' };

      assert.equal(claudeCodeRoot(env), dir);
    }),
);

test('extra environment variables do not change the root', () => {
  const env = {
    CLAUDE_CONFIG_DIR: '/srv/claude',
    HOME: '/home/ada',
    PATH: '/usr/bin',
  };

  assert.equal(claudeCodeRoot(env), '/srv/claude');
});

test('the root subpath gives the same claudeCodeRoot as the package entry', () => {
  const env = { HOME: '/home/ada' };

  assert.equal(claudeCodeRootFromSubpath, claudeCodeRoot);
  assert.equal(claudeCodeRootFromSubpath(env), '/home/ada/.claude');
});
