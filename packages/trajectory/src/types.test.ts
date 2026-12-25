import { TemporaryFiles } from '@zukhruf/fs';
import { test } from '@zukhruf/parameterized-test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ATIF_SCHEMA_VERSION,
  type Adapter,
  ClaudeCodeAdapter,
  type ClaudeCodePermissionDecision,
  ClaudeCodeSession,
  ClaudeCodeStore,
  type ClaudeCodeToolDenial,
  CodexStore,
  CodexThread,
  type Facts,
  type ReadResult,
  type Step,
  type SystemStep,
  type ToolCallFact,
  type ToolDenial,
  type Trajectory,
  type UserStep,
} from '@deepagents/trajectory';

/** A store of an agent the package does not cover, read by an adapter its host writes. */
class GooseSession {
  readonly id: string;
  readonly prompts: readonly string[];
  constructor(id: string, prompts: readonly string[]) {
    this.id = id;
    this.prompts = prompts;
  }
}

class GooseAdapter implements Adapter<GooseSession> {
  readonly agent = 'goose';
  readonly facts: Facts = {
    interrupts: () => [],
    toolDenials: () => [],
    answers: () => [],
    prompts: (trajectory) =>
      trajectory.steps.flatMap((step) =>
        step.source === 'user' && typeof step.message === 'string'
          ? [
              {
                trajectoryId: trajectory.session_id ?? '',
                stepId: step.step_id,
                form: 'typed' as const,
                text: step.message,
              },
            ]
          : [],
      ),
    toolCalls: () => [],
  };

  async read(session: GooseSession): Promise<ReadResult> {
    const steps = session.prompts.map((prompt, index): Step => ({
      step_id: index + 1,
      source: 'user',
      message: prompt,
    }));
    const first = steps.at(0);
    assert.ok(first);
    const trajectory: Trajectory = {
      schema_version: ATIF_SCHEMA_VERSION,
      session_id: session.id,
      agent: { name: this.agent, version: '1.0.0' },
      steps: [first, ...steps.slice(1)],
    };
    return { trajectory, diagnostics: [] };
  }
}

/** Reads any session through the port alone, as a host's miner does. */
async function typedPrompts<Session>(
  adapter: Adapter<Session>,
  session: Session,
) {
  const { trajectory } = await adapter.read(session);
  return trajectory.steps
    .filter((step) => step.source === 'user')
    .map((step) => step.message);
}

test('a host writes an adapter for an agent the package does not cover, and reads it through the port', async () => {
  const prompts = await typedPrompts(
    new GooseAdapter(),
    new GooseSession('g-1', ['plan the trip', 'book it']),
  );

  assert.deepEqual(prompts, ['plan the trip', 'book it']);
});

test('the same port reader reads the Claude Code adapter this package ships', async () => {
  await using dir = await new TemporaryFiles().directory('trajectory-');
  const path = join(dir.path, '7f1c2a90-0000-4000-8000-000000000031.jsonl');
  await writeFile(
    path,
    `${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'ship it' },
      uuid: 'u-1',
      timestamp: '2026-11-27T10:00:00.000Z',
      origin: { kind: 'human' },
      sessionId: '7f1c2a90-0000-4000-8000-000000000031',
      version: '2.1.332',
    })}\n`,
  );

  const prompts = await typedPrompts(
    new ClaudeCodeAdapter(),
    new ClaudeCodeSession(path),
  );

  assert.deepEqual(prompts, ['ship it']);
});

/** Never called: each line must fail to compile, and the typecheck target proves it. */
export function claimsTheTypeCheckerProves(user: UserStep, system: SystemStep) {
  // @ts-expect-error a store needs its root; the package never finds one in HOME
  new ClaudeCodeStore({});
  // @ts-expect-error a store needs its root; the package never finds one in HOME
  new CodexStore({});

  // @ts-expect-error a Claude Code adapter cannot be handed a Codex thread
  void new ClaudeCodeAdapter().read(new CodexThread('t-1', []));

  const toolCalls = [
    { tool_call_id: 'c-1', function_name: 'Bash', arguments: {} },
  ];
  // @ts-expect-error only an agent step has tool calls
  user = { ...user, tool_calls: toolCalls };
  // @ts-expect-error only an agent step has tool calls
  system = { ...system, tool_calls: toolCalls };
  // @ts-expect-error only an agent step names a model
  user = { ...user, model_name: 'claude-opus-5-5' };
  // @ts-expect-error only an agent step names a model
  system = { ...system, model_name: 'claude-opus-5-5' };
  // @ts-expect-error only an agent step has reasoning
  user = { ...user, reasoning_content: 'because' };
  // @ts-expect-error only an agent step has reasoning
  system = { ...system, reasoning_content: 'because' };
  // @ts-expect-error only an agent step has a reasoning effort
  user = { ...user, reasoning_effort: 'high' };
  // @ts-expect-error only an agent step has a reasoning effort
  system = { ...system, reasoning_effort: 'high' };
  // @ts-expect-error only an agent step has metrics
  user = { ...user, metrics: { prompt_tokens: 1 } };
  // @ts-expect-error only an agent step has metrics
  system = { ...system, metrics: { prompt_tokens: 1 } };

  const located = {
    trajectoryId: 's-1',
    stepId: 1,
    toolCallId: 'c-1',
    tool: 'Bash',
    arguments: {},
  };
  const unreturned: ToolCallFact = {
    kind: 'unreturned',
    ...located,
    // @ts-expect-error a call with no result carries no result text
    result: '',
  };
  // @ts-expect-error a returned call carries its result text and error flag
  const returned: ToolCallFact = { kind: 'returned', ...located };
  return [user, system, unreturned, returned];
}

/**
 * Never called, as above: a marked line must fail to compile, and every other
 * line must compile.
 */
export function claimsOnToolDenials(
  denial: ToolDenial,
  recorded: ClaudeCodeToolDenial,
  decision: ClaudeCodePermissionDecision,
) {
  // @ts-expect-error not every denial has a refuser: nobody refused an interrupted call
  const inEveryDenial: keyof ToolDenial = 'by';
  const refuser: string = denial.kind === 'refused' ? denial.by : 'nobody';
  const agentsWord: string =
    denial.kind === 'unrecognized' ? denial.recorded : denial.kind;
  const classifier: 'blocked' | 'unavailable' | 'none' =
    recorded.kind === 'refused' && recorded.by === 'auto-mode'
      ? recorded.classifier
      : 'none';

  const denied = {
    trajectoryId: 's-1',
    stepId: 1,
    toolCallId: 'c-1',
    tool: 'Bash',
    reason: '',
  };
  // @ts-expect-error every denial says its kind
  const kindless: ToolDenial = { ...denied, by: 'hook' };

  const refused = { kind: 'refused', ...denied } as const;
  // @ts-expect-error a permission refusal carries the decision that proves it
  const unproven: ClaudeCodeToolDenial = { ...refused, by: 'permission' };
  const unrecorded: ClaudeCodeToolDenial = { ...refused, by: 'unrecorded' };
  const unrecordedWithDecision: ClaudeCodeToolDenial = {
    ...refused,
    by: 'unrecorded',
    // @ts-expect-error a decision would name who refused
    decision,
  };
  const unrecordedWithEvent: ClaudeCodeToolDenial = {
    ...refused,
    by: 'unrecorded',
    // @ts-expect-error only a hook's refusal has an event
    event: 'PreToolUse',
  };
  const unrecordedWithClassifier: ClaudeCodeToolDenial = {
    ...refused,
    by: 'unrecorded',
    // @ts-expect-error only auto mode has a classifier
    classifier: 'blocked',
  };
  return [
    inEveryDenial,
    refuser,
    agentsWord,
    classifier,
    kindless,
    unproven,
    unrecorded,
    unrecordedWithDecision,
    unrecordedWithEvent,
    unrecordedWithClassifier,
  ];
}
