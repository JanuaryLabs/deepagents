import type { LanguageModelV4Prompt } from '@ai-sdk/provider';
import { waitFor } from '@zukhruf/testing/async';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type pg from 'pg';
import { z } from 'zod';

import { isRecord } from '@deepagents/context';
import type { EveAppSource } from '@deepagents/eve-testing';

/**
 * What the eve tests' fixture app is: its source, the environment its world
 * module and channel read, and the sessions its channel serves.
 */

const password = 'eve-test';
export const credentials = { username: 'test', password };
export const auth = `Basic ${Buffer.from(`test:${password}`).toString('base64')}`;
export const poolMax = 6;

/** The folder of the fixture apps. */
const apps = join(import.meta.dirname, '../../test');

/** `test/fixture/`, with folders under test/ copied over it in order, each overriding the files it holds. */
export function fixture(...overlays: string[]): EveAppSource {
  return {
    root: join(apps, 'fixture'),
    overlays: overlays.map((overlay) => join(apps, overlay)),
  };
}

/** The environment the fixture's world module and channel read. */
export function worldEnv(
  connectionString: string,
  overrides: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TEST_WORLD_URL: connectionString,
    TEST_WORLD_POOL_MAX: String(poolMax),
    TEST_WORLD_QUEUE_CONCURRENCY: String(poolMax - 2),
    TEST_WORLD_DEPLOYMENT_ID: 'eve-test-1',
    TEST_EVE_PASSWORD: password,
    ...overrides,
  };
}

export async function send(origin: string, path: string, message: string) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify({ message }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  return z.object({ sessionId: z.string() }).parse(await response.json());
}

export interface Fact {
  readonly type: string;
  readonly data: Record<string, unknown>;
}

const streamLine = z.looseObject({
  facts: z.array(z.custom<Fact>(isRecord)).optional(),
});

/** The facts of a session's stream, in order: each line holds `{ at, facts }` or a progress record. */
export async function facts(
  origin: string,
  sessionId: string,
): Promise<Fact[]> {
  const response = await fetch(
    `${origin}/eve/v1/session/${sessionId}/stream?startIndex=0&follow=false`,
    { headers: { authorization: auth } },
  );
  assert.equal(response.status, 200);
  return (await response.text())
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => streamLine.parse(JSON.parse(line)).facts ?? []);
}

export const settled = (all: Fact[]) =>
  all.filter((fact) => fact.type === 'turn.settled');

/** The session's facts, once eve has ended it. */
export async function endedFacts(
  origin: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<Fact[]> {
  return waitFor(
    async () => {
      const read = await facts(origin, sessionId);
      assert.ok(read.some((fact) => fact.type === 'session.ended'));
      return read;
    },
    { signal },
  );
}

/** The eve sessions that are not in `known`, oldest first: the runs of eve's `workflowEntry`, whose id is the session's. */
export async function newSessions(
  pool: pg.Pool,
  known: readonly string[] = [],
): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM workflow.workflow_runs
      WHERE name LIKE '%//workflowEntry' AND id <> ALL ($1::text[])
      ORDER BY created_at`,
    [known],
  );
  return rows.map((row) => row.id);
}

/** The replies of the session's settled turns, once it has `turns` of them. */
export async function replies(
  origin: string,
  sessionId: string,
  turns: number,
  signal: AbortSignal,
): Promise<unknown[]> {
  const all = await waitFor(
    async () => {
      const read = await facts(origin, sessionId);
      assert.equal(settled(read).length, turns);
      return read;
    },
    { signal },
  );
  return all
    .filter((fact) => fact.type === 'content.completed')
    .map((fact) => fact.data.value);
}

const recordedPrompt = z.custom<LanguageModelV4Prompt>(Array.isArray);

/** The prompts a fixture's model appended to its `TEST_PROMPTS_FILE`, one JSON line each, in order. */
export function parsePrompts(lines: string): LanguageModelV4Prompt[] {
  return lines
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => recordedPrompt.parse(JSON.parse(line)));
}
