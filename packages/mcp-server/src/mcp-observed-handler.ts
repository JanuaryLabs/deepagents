import { isInputRequiredResult } from '@modelcontextprotocol/server';
import type { Clock } from '@zukhruf/async';
import { isPromise } from 'node:util/types';

import { McpObserverFailedWarning } from './mcp-observer-failed-warning.ts';
import type {
  McpObserver,
  McpOperation,
  McpOperationEnd,
} from './mcp-observer.ts';

/** Who is told of each handler run, and the clock that times it. */
export type Observe = {
  clock: Pick<Clock, 'performance'>;
  observers: readonly McpObserver[];
};

/** Puts what the set adds around a bound handler. */
export type HandlerWrap = <Args extends unknown[], Result>(
  handler: (...args: Args) => Result | Promise<Result>,
) => (...args: Args) => Result | Promise<Result>;

export const unobserved: HandlerWrap = (handler) => handler;

/** What a handler that returned did. `isError` is a field of a tool's result alone. */
function readOutcome(
  kind: McpOperation['kind'],
  result: unknown,
): 'success' | 'tool_error' | 'input_required' {
  if (isInputRequiredResult(result)) {
    return 'input_required';
  }
  const failed =
    kind === 'tool' &&
    typeof result === 'object' &&
    result !== null &&
    'isError' in result &&
    result.isError === true;
  return failed ? 'tool_error' : 'success';
}

/** An observer without types can be an async function, whose promise is no end function. */
async function refuseStart(started: Promise<unknown>): Promise<never> {
  await started;
  throw new TypeError(
    'The observer returned a promise, not a function to call at the end',
  );
}

/** Tells the observers of each run of a handler. */
export function observed(
  { clock, observers }: Observe,
  { kind, name }: Pick<McpOperation, 'kind' | 'name'>,
): HandlerWrap {
  const warn = (failure: unknown) => {
    process.emitWarning(new McpObserverFailedWarning(failure, { kind, name }));
  };
  return (handler) =>
    async (...args) => {
      const operation: McpOperation =
        kind === 'resource' ? { kind, name } : { kind, name, input: args[0] };
      const ends = observers.flatMap((observer) => {
        try {
          const tell = observer(operation);
          if (isPromise(tell)) {
            void refuseStart(tell).catch(warn);
            return [];
          }
          return [tell];
        } catch (failure) {
          warn(failure);
          return [];
        }
      });
      const report = (end: McpOperationEnd) => {
        for (const tell of ends) {
          void Promise.try(tell, end).catch(warn);
        }
      };
      const startedAt = clock.performance.now();
      const elapsed = () => clock.performance.now() - startedAt;
      let result;
      try {
        result = await handler(...args);
      } catch (error) {
        report({ outcome: 'error', error, durationMs: elapsed() });
        throw error;
      }
      report({
        outcome: readOutcome(kind, result),
        result,
        durationMs: elapsed(),
      });
      return result;
    };
}
