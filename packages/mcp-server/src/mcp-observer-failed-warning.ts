import { inspect } from 'node:util';

import type { McpOperation } from './mcp-observer.ts';

/** An observer can throw any value. `String()` throws for some, such as `Object.create(null)`, and an error's `message` can be such a value or a getter that throws. */
function stringify(failure: unknown): string {
  try {
    return String(Error.isError(failure) ? failure.message : failure);
  } catch {
    return inspect(failure, { customInspect: false });
  }
}

/** An observer failed, and the call went on without it. The package emits it with `process.emitWarning`; `cause` is what the observer threw. */
export class McpObserverFailedWarning extends Error {
  readonly code = 'DEEPAGENTS_MCP_SERVER_OBSERVER_FAILED';
  /** The kind and the name, such as `tool: find_ticket`. */
  readonly detail: string;

  constructor(
    failure: unknown,
    { kind, name }: Pick<McpOperation, 'kind' | 'name'>,
  ) {
    super(
      `An observer failed, and the call goes on without it: ${stringify(failure)}`,
      { cause: failure },
    );
    this.name = 'McpObserverFailedWarning';
    this.detail = `${kind}: ${name}`;
  }
}
