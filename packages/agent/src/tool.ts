import type {
  JSONSchema7,
  Tool,
  ToolExecuteFunction,
  ToolExecutionOptions,
  ToolSet,
} from 'ai';

import type { TurnContext } from './turn-context.ts';

export type ClientToolSet = Record<
  string,
  { inputSchema: JSONSchema7; description: string }
>;

export type ToolRecovery = 'idempotent';

export type ZukhrufTool<
  INPUT,
  OUTPUT,
  CONTEXT extends Record<string, unknown>,
> = Tool<INPUT, OUTPUT, CONTEXT> & {
  /** Allows one automatic replay after a worker crash. */
  recovery?: ToolRecovery;
};

/**
 * Every tool gets the turn context, so a tool whose `contextSchema` needs a
 * field the turn context lacks, or types one differently, does not compile.
 * The callbacks take the context as a parameter, which TypeScript checks
 * contravariantly; `contextSchema` itself is covariant and cannot say it.
 */
export type ZukhrufToolSet = Record<
  string,
  ToolSet[string] & {
    execute?: ToolExecuteFunction<never, unknown, TurnContext>;
    onInputStart?: (
      options: ToolExecutionOptions<TurnContext>,
    ) => void | PromiseLike<void>;
    onInputDelta?: (
      options: { inputTextDelta: string } & ToolExecutionOptions<TurnContext>,
    ) => void | PromiseLike<void>;
    onInputAvailable?: (
      options: { input: never } & ToolExecutionOptions<TurnContext>,
    ) => void | PromiseLike<void>;
    recovery?: ToolRecovery;
  }
>;

export function defineTool<
  INPUT,
  OUTPUT,
  CONTEXT extends Record<string, unknown>,
>(
  definition: ZukhrufTool<INPUT, OUTPUT, CONTEXT> & {
    execute: ToolExecuteFunction<INPUT, OUTPUT, CONTEXT>;
  },
): ZukhrufTool<INPUT, OUTPUT, CONTEXT> & {
  execute: ToolExecuteFunction<INPUT, OUTPUT, CONTEXT>;
};
export function defineTool<
  INPUT,
  OUTPUT,
  CONTEXT extends Record<string, unknown>,
>(
  definition: ZukhrufTool<INPUT, OUTPUT, CONTEXT>,
): ZukhrufTool<INPUT, OUTPUT, CONTEXT>;
export function defineTool<INPUT, CONTEXT extends Record<string, unknown>>(
  definition: ZukhrufTool<INPUT, never, CONTEXT>,
): ZukhrufTool<INPUT, never, CONTEXT>;
export function defineTool<OUTPUT, CONTEXT extends Record<string, unknown>>(
  definition: ZukhrufTool<never, OUTPUT, CONTEXT>,
): ZukhrufTool<never, OUTPUT, CONTEXT>;
export function defineTool<CONTEXT extends Record<string, unknown>>(
  definition: ZukhrufTool<never, never, CONTEXT>,
): ZukhrufTool<never, never, CONTEXT>;
/** Typing helper like the AI SDK's `tool()`, which returns its argument as is. */
export function defineTool(definition: unknown): unknown {
  return definition;
}
