import type { APICallError } from 'ai';

const marker: unique symbol = Symbol.for(
  'deepagents.react-genai.TurnRefusedError',
);

/**
 * The server refused a turn before storing anything, such as Zukhruf's 4xx
 * answer to the turn's POST: a resend comes from the composer, not a retry.
 * `cause` is the AI SDK's `APICallError` with the status and the body.
 */
export class TurnRefusedError extends Error {
  private readonly [marker] = true;
  override readonly name = 'TurnRefusedError';
  declare readonly cause: APICallError;
  /**
   * The turn's new user message left the chat, for a composer to take back,
   * as `AgentProvider` does for a submit: Try again has nothing to resend. A
   * regenerate's refusal keeps its message, and its Try again.
   */
  readonly withdrawn: boolean;

  constructor(cause: APICallError, { withdrawn }: { withdrawn: boolean }) {
    super(cause.message, { cause });
    this.withdrawn = withdrawn;
  }

  /** Matches across copies of the package, as the AI SDK's own errors do. */
  static isInstance(error: unknown): error is TurnRefusedError {
    return typeof error === 'object' && error !== null && marker in error;
  }
}
