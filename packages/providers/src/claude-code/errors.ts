/**
 * Why Claude Code cannot answer: it does not spend a Claude plan login
 * (`no-plan-login`), its session did not start, ended or went silent
 * (`session-failed`), the plan refused a request for longer than its session
 * window (`plan-limit`), or the request met a fault that a person must clear, or
 * a reply that is not known here (`request-failed`).
 */
export type ClaudeCodeErrorCode =
  'no-plan-login' | 'session-failed' | 'plan-limit' | 'request-failed';

/**
 * A fault that another try does not clear. The fault of one request is an
 * error of the AI SDK instead, `APICallError` or `NoObjectGeneratedError`.
 */
export class ClaudeCodeError extends Error {
  override readonly name = 'ClaudeCodeError';
  readonly code: ClaudeCodeErrorCode;

  constructor(
    code: ClaudeCodeErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = code;
  }
}
