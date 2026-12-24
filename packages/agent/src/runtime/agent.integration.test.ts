import { MockLanguageModelV4 } from 'ai/test';
import assert from 'node:assert/strict';
import test from 'node:test';

import * as zukhruf from '@deepagents/agent';
import * as conversationSchedulingPlugin from '@deepagents/agent/conversation-scheduling';

import { buildSandbox } from '../testing/build-sandbox.fixture.ts';

const { defineAgent } = zukhruf;

const model = new MockLanguageModelV4();
const sandbox = buildSandbox();

test('defineAgent declares the subagents an agent may spawn', () => {
  const researcher = defineAgent({
    name: 'researcher',
    model,
    sandbox,
    instructions: [],
  });
  const root = defineAgent({
    name: 'root',
    model,
    sandbox,
    instructions: [],
    subagents: [researcher],
  });

  assert.deepEqual(root.subagents, [researcher]);
  assert.deepEqual(researcher.subagents, []);
});

test('defineAgent leaves collaboration-tool injection to turn execution', () => {
  const declaration = defineAgent({
    name: 'root',
    model,
    sandbox,
    instructions: [],
  });

  assert.deepEqual(declaration.tools, {});
});

test('the customer barrel hides runtime wiring and injected tool implementations', () => {
  assert.deepEqual(
    [
      'AgentControlPlane',
      'ConversationScheduler',
      'conversationScheduling',
      'AgentDeclarationRegistry',
      'AgentDirectory',
      'AgentStatusProjector',
      'AgentTurnExecutor',
      'ApprovalController',
      'MailboxCoordinator',
      'spawnAgentTool',
      'sendMessageTool',
      'followupTaskTool',
      'listAgentsTool',
      'waitAgentTool',
      'interruptAgentTool',
    ].filter((internal) => internal in zukhruf),
    [],
    'internal wiring is not exported',
  );
});

test('conversation scheduling is available only through its plugin subpath, and the wake schedulers only through the customer barrel', () => {
  assert.equal(
    typeof conversationSchedulingPlugin.conversationScheduling,
    'function',
  );
  assert.equal(typeof zukhruf.WakeScheduler, 'function');
  assert.equal(typeof zukhruf.PgBossWakeScheduler, 'function');
  assert.deepStrictEqual(
    ['ConversationScheduler', 'WakeScheduler', 'PgBossWakeScheduler'].filter(
      (name) => name in conversationSchedulingPlugin,
    ),
    [],
  );
});

test('the customer barrel does not expose the HTTP transport plugin', () => {
  assert.equal('http' in zukhruf, false);
  assert.equal('projectHttp' in zukhruf, false);
  assert.equal('ZUKHRUF_SESSION_ID_HEADER' in zukhruf, false);
});
