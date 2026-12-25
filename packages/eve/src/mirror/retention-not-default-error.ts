import { errors } from '../error-scope.ts';

/** eve deletes the run data of a session whose retention is not `"default"` when it ends, so the mirror could lose its tail (ADR 0006). */
export class RetentionNotDefaultError extends Error {
  override readonly name = 'RetentionNotDefaultError';
  static {
    errors.brand(this, 'RetentionNotDefaultError');
  }
  readonly sessionId: string;
  readonly retention: string;

  constructor(sessionId: string, retention: string) {
    super(
      `Session ${sessionId} runs with retention "${retention}"; set experimental.workflow.retention: 'default' on its agent.`,
    );
    this.sessionId = sessionId;
    this.retention = retention;
  }
}
