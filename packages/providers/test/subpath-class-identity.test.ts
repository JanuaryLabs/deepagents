import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as claude from '@deepagents/providers/claude';
import * as codex from '@deepagents/providers/codex';

// ADR 0003: both subpaths export the one PostgresAccountStore class, so a host
// that shares one store between them can check it with instanceof.
test('the Claude and Codex subpaths export one PostgresAccountStore class', () => {
  assert.equal(claude.PostgresAccountStore, codex.PostgresAccountStore);
});
