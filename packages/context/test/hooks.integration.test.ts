import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  HookDeniedError,
  type HooksConfig,
  type PreToolUseEvent,
  runHooks,
} from '@deepagents/context';

describe('Hooks System', () => {
  describe('runHooks - PreToolUse', () => {
    it('should allow when no hooks configured', async () => {
      const config: HooksConfig = {};
      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: { command: 'ls' },
      });
      assert.strictEqual(result, undefined);
    });

    it('should allow when hook returns void', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => {
                //
              },
            ],
          },
        ],
      };
      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: { command: 'ls' },
      });
      assert.strictEqual(result, undefined);
    });

    it('should deny when hook returns deny', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => ({ decision: 'deny' as const, reason: 'Not allowed' }),
            ],
          },
        ],
      };
      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: { command: 'rm -rf /' },
      });
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Not allowed',
      });
    });

    it('should update tool_input when hook returns updatedInput', async () => {
      const event: PreToolUseEvent = {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: { command: 'echo hello' },
      };
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => ({
                decision: 'allow' as const,
                updatedInput: { command: 'echo hello --safe' },
              }),
            ],
          },
        ],
      };
      await runHooks('PreToolUse', config, event);
      assert.strictEqual(event.tool_input.command, 'echo hello --safe');
    });

    it('should match only tools matching the regex', async () => {
      const calls: string[] = [];
      const config: HooksConfig = {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              (event) => {
                calls.push(event.tool_name);
              },
            ],
          },
        ],
      };

      await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });
      await runHooks('PreToolUse', config, {
        tool_name: 'Edit',
        tool_use_id: 'call-2',
        tool_input: {},
      });

      assert.deepStrictEqual(calls, ['Bash']);
    });

    it('should support regex matchers with alternation', async () => {
      const calls: string[] = [];
      const config: HooksConfig = {
        PreToolUse: [
          {
            matcher: 'Edit|Write',
            hooks: [
              (event) => {
                calls.push(event.tool_name);
              },
            ],
          },
        ],
      };

      await runHooks('PreToolUse', config, {
        tool_name: 'Edit',
        tool_use_id: 'call-1',
        tool_input: {},
      });
      await runHooks('PreToolUse', config, {
        tool_name: 'Write',
        tool_use_id: 'call-2',
        tool_input: {},
      });
      await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-3',
        tool_input: {},
      });

      assert.deepStrictEqual(calls, ['Edit', 'Write']);
    });

    it('should match all tools when matcher is undefined', async () => {
      const calls: string[] = [];
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              (event) => {
                calls.push(event.tool_name);
              },
            ],
          },
        ],
      };

      await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });
      await runHooks('PreToolUse', config, {
        tool_name: 'Edit',
        tool_use_id: 'call-2',
        tool_input: {},
      });

      assert.deepStrictEqual(calls, ['Bash', 'Edit']);
    });

    it('should short-circuit on first deny in sequential execution', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => {
                calls.push(1);
              },
              () => {
                calls.push(2);
                return { decision: 'deny' as const, reason: 'blocked' };
              },
              () => {
                calls.push(3);
              },
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.deepStrictEqual(calls, [1, 2]);
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'blocked',
      });
    });

    it('should chain modifications across multiple hooks', async () => {
      const event: PreToolUseEvent = {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: { command: 'original' },
      };
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => ({
                decision: 'allow' as const,
                updatedInput: { command: 'modified-1' },
              }),
              (e) => ({
                decision: 'allow' as const,
                updatedInput: { command: e.tool_input.command + '-then-2' },
              }),
            ],
          },
        ],
      };

      await runHooks('PreToolUse', config, event);
      assert.strictEqual(event.tool_input.command, 'modified-1-then-2');
    });

    it('should support async handlers', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 10));
                return { decision: 'deny' as const, reason: 'async deny' };
              },
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'async deny',
      });
    });

    it('should support multiple matcher groups for same event', async () => {
      const calls: string[] = [];
      const config: HooksConfig = {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              () => {
                calls.push('bash-hook');
              },
            ],
          },
          {
            matcher: 'Edit',
            hooks: [
              () => {
                calls.push('edit-hook');
              },
            ],
          },
        ],
      };

      await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });
      assert.deepStrictEqual(calls, ['bash-hook']);
    });

    it('should pass tool_use_id to handlers', async () => {
      let capturedId: string | undefined;
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              (event) => {
                capturedId = event.tool_use_id;
              },
            ],
          },
        ],
      };

      await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'toolu_abc123',
        tool_input: {},
      });

      assert.strictEqual(capturedId, 'toolu_abc123');
    });
  });

  describe('runHooks - PostToolUse', () => {
    it('should run all matching handlers in parallel', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        PostToolUse: [
          {
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 20));
                calls.push(1);
              },
              async () => {
                await new Promise((r) => setTimeout(r, 10));
                calls.push(2);
              },
            ],
          },
        ],
      };

      await runHooks('PostToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
        tool_response: 'output',
      });

      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[0], 2);
      assert.strictEqual(calls[1], 1);
    });

    it('should pass tool_response and tool_use_id to handlers', async () => {
      let capturedResponse: unknown;
      let capturedId: string | undefined;
      const config: HooksConfig = {
        PostToolUse: [
          {
            hooks: [
              (event) => {
                capturedResponse = event.tool_response;
                capturedId = event.tool_use_id;
              },
            ],
          },
        ],
      };

      await runHooks('PostToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'toolu_xyz',
        tool_input: {},
        tool_response: { stdout: 'hello', code: 0 },
      });

      assert.deepStrictEqual(capturedResponse, { stdout: 'hello', code: 0 });
      assert.strictEqual(capturedId, 'toolu_xyz');
    });
  });

  describe('runHooks - PostToolUseFailure', () => {
    it('should pass error string and is_interrupt to handlers', async () => {
      let capturedError: string | undefined;
      let capturedInterrupt: boolean | undefined;
      let capturedId: string | undefined;
      const config: HooksConfig = {
        PostToolUseFailure: [
          {
            hooks: [
              (event) => {
                capturedError = event.error;
                capturedInterrupt = event.is_interrupt;
                capturedId = event.tool_use_id;
              },
            ],
          },
        ],
      };

      await runHooks('PostToolUseFailure', config, {
        tool_name: 'Bash',
        tool_use_id: 'toolu_fail',
        tool_input: { command: 'bad' },
        error: 'Command failed with exit code 1',
        is_interrupt: false,
      });

      assert.strictEqual(capturedError, 'Command failed with exit code 1');
      assert.strictEqual(capturedInterrupt, false);
      assert.strictEqual(capturedId, 'toolu_fail');
    });

    it('should respect matcher for failure events', async () => {
      const calls: string[] = [];
      const config: HooksConfig = {
        PostToolUseFailure: [
          {
            matcher: 'Bash',
            hooks: [
              (event) => {
                calls.push(event.tool_name);
              },
            ],
          },
        ],
      };

      await runHooks('PostToolUseFailure', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
        error: 'fail',
        is_interrupt: false,
      });
      await runHooks('PostToolUseFailure', config, {
        tool_name: 'Edit',
        tool_use_id: 'call-2',
        tool_input: {},
        error: 'fail',
        is_interrupt: false,
      });

      assert.deepStrictEqual(calls, ['Bash']);
    });

    it('should pass is_interrupt true for aborted operations', async () => {
      let capturedInterrupt: boolean | undefined;
      const config: HooksConfig = {
        PostToolUseFailure: [
          {
            hooks: [
              (event) => {
                capturedInterrupt = event.is_interrupt;
              },
            ],
          },
        ],
      };

      await runHooks('PostToolUseFailure', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
        error: 'Operation aborted',
        is_interrupt: true,
      });

      assert.strictEqual(capturedInterrupt, true);
    });
  });

  describe('runHooks - Stop', () => {
    it('should allow when hook returns void', async () => {
      const config: HooksConfig = {
        Stop: [
          {
            hooks: [
              () => {
                //
              },
            ],
          },
        ],
      };
      const result = await runHooks('Stop', config, {
        stop_hook_active: false,
        last_assistant_message: 'Agent finished',
      });
      assert.strictEqual(result, undefined);
    });

    it('should deny when hook returns deny', async () => {
      const config: HooksConfig = {
        Stop: [
          {
            hooks: [
              (event) => {
                if (!event.last_assistant_message.includes('verified')) {
                  return {
                    decision: 'deny' as const,
                    reason: 'Response must include verification',
                  };
                }
              },
            ],
          },
        ],
      };

      const result = await runHooks('Stop', config, {
        stop_hook_active: false,
        last_assistant_message: 'Some incomplete response',
      });
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Response must include verification',
      });
    });

    it('should not apply matcher for Stop events', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        Stop: [
          {
            matcher: 'anything',
            hooks: [
              () => {
                calls.push(1);
              },
            ],
          },
        ],
      };

      await runHooks('Stop', config, {
        stop_hook_active: false,
        last_assistant_message: 'done',
      });
      assert.deepStrictEqual(calls, [1]);
    });

    it('should pass stop_hook_active false on first run and true on retry', async () => {
      const receivedValues: boolean[] = [];
      const config: HooksConfig = {
        Stop: [
          {
            hooks: [
              (event) => {
                receivedValues.push(event.stop_hook_active);
                if (!event.stop_hook_active) {
                  return {
                    decision: 'deny' as const,
                    reason: 'Needs improvement',
                  };
                }
              },
            ],
          },
        ],
      };

      await runHooks('Stop', config, {
        stop_hook_active: false,
        last_assistant_message: 'first attempt',
      });

      await runHooks('Stop', config, {
        stop_hook_active: true,
        last_assistant_message: 'retry attempt',
      });

      assert.deepStrictEqual(receivedValues, [false, true]);
    });

    it('should allow hook to bail out on retry using stop_hook_active', async () => {
      const config: HooksConfig = {
        Stop: [
          {
            hooks: [
              (event) => {
                if (event.stop_hook_active) return;
                return {
                  decision: 'deny' as const,
                  reason: 'Blocked',
                };
              },
            ],
          },
        ],
      };

      const firstResult = await runHooks('Stop', config, {
        stop_hook_active: false,
        last_assistant_message: 'attempt',
      });
      assert.deepStrictEqual(firstResult, {
        decision: 'deny',
        reason: 'Blocked',
      });

      const retryResult = await runHooks('Stop', config, {
        stop_hook_active: true,
        last_assistant_message: 'retry attempt',
      });
      assert.strictEqual(retryResult, undefined);
    });
  });

  describe('runHooks - UserPromptSubmit', () => {
    it('should allow when hook returns void', async () => {
      const config: HooksConfig = {
        UserPromptSubmit: [{ hooks: [() => {}] }],
      };
      const result = await runHooks('UserPromptSubmit', config, {
        prompt: 'Hello',
      });
      assert.strictEqual(result, undefined);
    });

    it('should deny when hook returns deny', async () => {
      const config: HooksConfig = {
        UserPromptSubmit: [
          {
            hooks: [
              (event) => {
                if (event.prompt.includes('forbidden')) {
                  return {
                    decision: 'deny' as const,
                    reason: 'Forbidden content detected',
                  };
                }
              },
            ],
          },
        ],
      };

      const result = await runHooks('UserPromptSubmit', config, {
        prompt: 'This is forbidden content',
      });
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Forbidden content detected',
      });
    });

    it('should pass prompt to handlers', async () => {
      let capturedPrompt: string | undefined;
      const config: HooksConfig = {
        UserPromptSubmit: [
          {
            hooks: [(event) => { capturedPrompt = event.prompt; }],
          },
        ],
      };

      await runHooks('UserPromptSubmit', config, {
        prompt: 'What is the weather?',
      });

      assert.strictEqual(capturedPrompt, 'What is the weather?');
    });

    it('should run sequentially as a pre-hook', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        UserPromptSubmit: [
          {
            hooks: [
              () => { calls.push(1); },
              () => {
                calls.push(2);
                return { decision: 'deny' as const, reason: 'stop' };
              },
              () => { calls.push(3); },
            ],
          },
        ],
      };

      await runHooks('UserPromptSubmit', config, { prompt: 'test' });
      assert.deepStrictEqual(calls, [1, 2]);
    });
  });

  describe('runHooks - SessionStart', () => {
    it('should allow when hook returns void', async () => {
      const config: HooksConfig = {
        SessionStart: [{ hooks: [() => {}] }],
      };
      const result = await runHooks('SessionStart', config, {
        agent_name: 'assistant',
      });
      assert.strictEqual(result, undefined);
    });

    it('should deny to block session start', async () => {
      const config: HooksConfig = {
        SessionStart: [
          {
            hooks: [
              () => ({
                decision: 'deny' as const,
                reason: 'Not authorized',
              }),
            ],
          },
        ],
      };

      const result = await runHooks('SessionStart', config, {
        agent_name: 'assistant',
      });
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Not authorized',
      });
    });

    it('should pass agent_name to handlers', async () => {
      let capturedName: string | undefined;
      const config: HooksConfig = {
        SessionStart: [
          {
            hooks: [(event) => { capturedName = event.agent_name; }],
          },
        ],
      };

      await runHooks('SessionStart', config, { agent_name: 'my-agent' });
      assert.strictEqual(capturedName, 'my-agent');
    });
  });

  describe('runHooks - SessionEnd', () => {
    it('should run handlers in parallel as a post-hook', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        SessionEnd: [
          {
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 20));
                calls.push(1);
              },
              async () => {
                await new Promise((r) => setTimeout(r, 10));
                calls.push(2);
              },
            ],
          },
        ],
      };

      await runHooks('SessionEnd', config, { agent_name: 'assistant' });
      assert.strictEqual(calls.length, 2);
      assert.strictEqual(calls[0], 2);
      assert.strictEqual(calls[1], 1);
    });

    it('should pass agent_name to handlers', async () => {
      let capturedName: string | undefined;
      const config: HooksConfig = {
        SessionEnd: [
          {
            hooks: [(event) => { capturedName = event.agent_name; }],
          },
        ],
      };

      await runHooks('SessionEnd', config, { agent_name: 'cleanup-agent' });
      assert.strictEqual(capturedName, 'cleanup-agent');
    });
  });

  describe('additionalContext', () => {
    it('should collect additionalContext from pre-hook allow results', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => ({
                decision: 'allow' as const,
                additionalContext: 'Use caution with this tool',
              }),
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: { command: 'rm file.txt' },
      });

      assert.ok(result);
      assert.strictEqual(result!.decision, 'allow');
      assert.strictEqual(
        (result as { additionalContext: string }).additionalContext,
        'Use caution with this tool',
      );
    });

    it('should concatenate additionalContext from multiple pre-hooks', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => ({
                decision: 'allow' as const,
                additionalContext: 'Context A',
              }),
              () => ({
                decision: 'allow' as const,
                additionalContext: 'Context B',
              }),
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.ok(result);
      assert.strictEqual(result!.decision, 'allow');
      assert.strictEqual(
        (result as { additionalContext: string }).additionalContext,
        'Context A\nContext B',
      );
    });

    it('should collect additionalContext from post-hook results', async () => {
      const config: HooksConfig = {
        PostToolUse: [
          {
            hooks: [
              () => ({
                decision: 'allow' as const,
                additionalContext: 'Tool ran successfully, check output',
              }),
            ],
          },
        ],
      };

      const result = await runHooks('PostToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
        tool_response: 'ok',
      });

      assert.ok(result);
      assert.strictEqual(result!.decision, 'allow');
      assert.strictEqual(
        (result as { additionalContext: string }).additionalContext,
        'Tool ran successfully, check output',
      );
    });

    it('should include additionalContext on deny results', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => ({
                decision: 'deny' as const,
                reason: 'Not allowed',
                additionalContext: 'Try a different approach',
              }),
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.ok(result);
      assert.strictEqual(result!.decision, 'deny');
      assert.strictEqual(
        (result as { additionalContext: string }).additionalContext,
        'Try a different approach',
      );
    });
  });

  describe('continue: false', () => {
    it('should short-circuit pre-hooks with deny result', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              () => {
                calls.push(1);
                return { continue: false as const, stopReason: 'Emergency stop' };
              },
              () => { calls.push(2); },
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.deepStrictEqual(calls, [1]);
      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Emergency stop',
      });
    });

    it('should use default reason when stopReason is not provided', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [() => ({ continue: false as const })],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Hook terminated execution',
      });
    });

    it('should kill from post-hooks too', async () => {
      const config: HooksConfig = {
        PostToolUse: [
          {
            hooks: [
              () => ({ continue: false as const, stopReason: 'Post-hook kill' }),
            ],
          },
        ],
      };

      const result = await runHooks('PostToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
        tool_response: 'ok',
      });

      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Post-hook kill',
      });
    });

    it('should work on Stop hooks', async () => {
      const config: HooksConfig = {
        Stop: [
          {
            hooks: [
              () => ({ continue: false as const, stopReason: 'Abort session' }),
            ],
          },
        ],
      };

      const result = await runHooks('Stop', config, {
        stop_hook_active: false,
        last_assistant_message: 'response',
      });

      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'Abort session',
      });
    });
  });

  describe('timeout', () => {
    it('should treat timed-out pre-hook handlers as void', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            timeout: 50,
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 200));
                return { decision: 'deny' as const, reason: 'should not reach' };
              },
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.strictEqual(result, undefined);
    });

    it('should not timeout fast handlers', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            timeout: 500,
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 10));
                return { decision: 'deny' as const, reason: 'fast deny' };
              },
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'fast deny',
      });
    });

    it('should timeout post-hook groups silently', async () => {
      const calls: number[] = [];
      const config: HooksConfig = {
        PostToolUse: [
          {
            timeout: 50,
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 200));
                calls.push(1);
              },
            ],
          },
          {
            hooks: [
              () => { calls.push(2); },
            ],
          },
        ],
      };

      await runHooks('PostToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
        tool_response: 'ok',
      });

      assert.deepStrictEqual(calls, [2]);
    });

    it('should not apply timeout when not configured', async () => {
      const config: HooksConfig = {
        PreToolUse: [
          {
            hooks: [
              async () => {
                await new Promise((r) => setTimeout(r, 30));
                return { decision: 'deny' as const, reason: 'delayed deny' };
              },
            ],
          },
        ],
      };

      const result = await runHooks('PreToolUse', config, {
        tool_name: 'Bash',
        tool_use_id: 'call-1',
        tool_input: {},
      });

      assert.deepStrictEqual(result, {
        decision: 'deny',
        reason: 'delayed deny',
      });
    });
  });

  describe('HookDeniedError', () => {
    it('should have correct name and message', () => {
      const err = new HookDeniedError('bad tool');
      assert.strictEqual(err.name, 'HookDeniedError');
      assert.strictEqual(err.message, 'Hook denied: bad tool');
      assert.strictEqual(err.reason, 'bad tool');
      assert.ok(err instanceof Error);
    });
  });
});
