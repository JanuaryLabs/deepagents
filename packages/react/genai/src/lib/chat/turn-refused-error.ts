import type { APICallError } from 'ai';

import type { ComposerUploadedFile } from '@deepagents/react-input/browser';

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
  /**
   * The files the refused submit uploaded, each with the File it was given,
   * for the composer to take back as uploaded files, as `ChatComposer` does:
   * a resend sends their receipts and uploads nothing again.
   */
  readonly uploaded: ReadonlyArray<{
    file: File;
    uploadedFile: ComposerUploadedFile;
  }>;

  constructor(
    cause: APICallError,
    { withdrawn, uploaded }: Pick<TurnRefusedError, 'withdrawn' | 'uploaded'>,
  ) {
    super(cause.message, { cause });
    this.withdrawn = withdrawn;
    this.uploaded = uploaded;
  }

  /** Matches across copies of the package, as the AI SDK's own errors do. */
  static isInstance(error: unknown): error is TurnRefusedError {
    return typeof error === 'object' && error !== null && marker in error;
  }
}
