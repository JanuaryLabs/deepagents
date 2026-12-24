import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

describe('the manifest', () => {
  it('asks a host for the SDK alone, and installs @zukhruf/async alone', async () => {
    const manifest = z
      .object({
        dependencies: z.record(z.string(), z.string()),
        peerDependencies: z.record(z.string(), z.string()),
        optionalDependencies: z.undefined().optional(),
      })
      .parse(
        JSON.parse(
          await readFile(
            new URL(import.meta.resolve('@deepagents/mcp-server/package.json')),
            'utf8',
          ),
        ),
      );

    assert.deepStrictEqual(Object.keys(manifest.peerDependencies), [
      '@modelcontextprotocol/server',
    ]);
    assert.deepStrictEqual(Object.keys(manifest.dependencies), [
      '@zukhruf/async',
    ]);
  });
});
