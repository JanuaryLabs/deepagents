import type { McpServerPrimitive } from './mcp-server-primitive.ts';

/** One run of a handler. */
export type McpOperation = Pick<McpServerPrimitive<never>, 'kind' | 'name'>;

/** How a handler run ended. It says what the handler did, not what the client got. */
export type McpOperationEnd =
  | {
      readonly outcome: 'success' | 'tool_error' | 'input_required';
      readonly durationMs: number;
    }
  | {
      readonly outcome: 'error';
      readonly error: unknown;
      readonly durationMs: number;
    };

/**
 * Called when a handler is about to run; the function it returns is called
 * when the handler has settled. The first call is synchronous. The returned
 * function may be asynchronous, and nothing waits for it.
 *
 * `error` is the object that the SDK reads next, so an observer must not
 * change it.
 */
export type McpObserver = (
  operation: McpOperation,
) => (end: McpOperationEnd) => void | Promise<void>;
