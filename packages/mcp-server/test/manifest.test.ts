import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';

describe('the manifest', () => {
  it('requires the SDK alone of a host, takes OpenTelemetry as an optional peer, and installs @zukhruf/async alone', async () => {
    const manifest = z
      .object({
        dependencies: z.record(z.string(), z.string()),
        peerDependencies: z.record(z.string(), z.string()),
        peerDependenciesMeta: z.record(
          z.string(),
          z.object({ optional: z.boolean() }),
        ),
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
      '@opentelemetry/api',
    ]);
    assert.deepStrictEqual(manifest.peerDependenciesMeta, {
      '@opentelemetry/api': { optional: true },
    });
    assert.deepStrictEqual(Object.keys(manifest.dependencies), [
      '@zukhruf/async',
    ]);
  });
});
