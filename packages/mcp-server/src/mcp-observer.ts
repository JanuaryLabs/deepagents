/**
 * One run of a handler. `input` is what the handler is called with, after the
 * schema parsed it, and `undefined` without a schema.
 */
export type McpOperation =
  | {
      readonly kind: 'tool' | 'prompt';
      readonly name: string;
      readonly input: unknown;
    }
  | { readonly kind: 'resource'; readonly name: string };

/**
 * How a handler run ended. It says what the handler did, not what the client
 * got. `result` is the value the handler returned.
 */
export type McpOperationEnd =
  | {
      readonly outcome: 'success' | 'tool_error' | 'input_required';
      readonly result: unknown;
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
 * `input`, `result` and `error` are the objects that the handler and the SDK
 * use, so an observer must not change them.
 */
export type McpObserver = (
  operation: McpOperation,
) => (end: McpOperationEnd) => void | Promise<void>;
