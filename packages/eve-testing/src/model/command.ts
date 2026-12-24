import type { LanguageModelV4CallOptions } from '@ai-sdk/provider';
import assert from 'node:assert/strict';

import { type ScriptedPart, text, toolCall } from './parts.ts';
import { latestInput } from './prompt.ts';

/**
 * The command protocol between a test and its scripted model: the test sends
 * `CMD <tool> <json>`, the model calls the tool with that input and replies
 * `RESULT <output>`, and the test reads the tool's output back with `result`.
 */

/** The message that makes the model call `tool` with `input`. */
export function cmd(tool: string, input: Record<string, unknown>): string {
  return `CMD ${tool} ${JSON.stringify(input)}`;
}

/** A tool's output, read from the model's `RESULT <output>` reply. */
export function result(reply: string): unknown {
  assert.match(reply, /^RESULT /);
  const output: unknown = JSON.parse(reply.slice('RESULT '.length));
  assert.ok(typeof output === 'object' && output !== null);
  return 'value' in output ? output.value : output;
}

/**
 * The model's side: a tool result gets `RESULT <output>`, and a latest input
 * of `CMD <tool> <json>` gets the tool call. Any other call is no command,
 * left to the caller's own script.
 */
export function commandAnswer({
  prompt,
}: LanguageModelV4CallOptions): ScriptedPart[] | undefined {
  const last = prompt.at(-1);
  if (last?.role === 'tool') {
    const output = last.content
      .flatMap((part) => (part.type === 'tool-result' ? [part.output] : []))
      .at(0);
    return text(`RESULT ${JSON.stringify(output ?? null)}`);
  }
  const input = latestInput(prompt);
  if (!input.startsWith('CMD ')) return undefined;
  const [, toolName = '', ...rest] = input.split(' ');
  return toolCall(toolName, JSON.parse(rest.join(' ') || '{}'));
}
