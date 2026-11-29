import { DictationError, type DictationErrorCode } from './DictationError.ts';

/** How a dictation that keeps its clip ends: the text goes in, or goes in and is sent. */
export type DictationEnd = 'insert' | 'send';

export type DictationTranscribe = (
  audio: Blob,
  options: { signal: AbortSignal },
) => Promise<{ text: string }>;

export type DictationSessionSnapshot =
  | { status: 'starting' }
  | { status: 'recording' }
  | { status: 'finishing'; end: DictationEnd }
  | { status: 'ended' }
  | { status: 'failed'; error: DictationError };

type Devices = { stream: MediaStream; recorder: MediaRecorder };

type Phase =
  | { status: 'starting' }
  | ({ status: 'recording' } & Devices)
  | ({ status: 'stopping'; end: DictationEnd } & Devices)
  | { status: 'transcribing'; end: DictationEnd }
  | { status: 'ended' }
  | { status: 'failed'; error: DictationError };

type FinalPhase = Extract<Phase, { status: 'ended' | 'failed' }>;

const deviceErrorCodes = new Map<string, DictationErrorCode>([
  ['NotAllowedError', 'permission-denied'],
  ['NotFoundError', 'no-microphone'],
  ['NotReadableError', 'microphone-in-use'],
]);

function snapshotOf(phase: Phase): DictationSessionSnapshot {
  switch (phase.status) {
    case 'starting':
    case 'ended':
      return { status: phase.status };
    case 'recording':
      return { status: 'recording' };
    case 'stopping':
    case 'transcribing':
      return { status: 'finishing', end: phase.end };
    case 'failed':
      return { status: 'failed', error: phase.error };
  }
}

/**
 * One dictation attempt, from the start to its end: the microphone, the
 * recorder, the transcription of the clip, and the one abort that drops them.
 */
export class DictationSession {
  #phase: Phase = { status: 'starting' };
  #snapshot: DictationSessionSnapshot = { status: 'starting' };
  readonly #abort = new AbortController();
  readonly #listeners = new Set<() => void>();
  readonly #transcriptListeners = new Set<
    (text: string, end: DictationEnd) => void
  >();
  readonly #transcribe: DictationTranscribe;

  private constructor(transcribe: DictationTranscribe) {
    this.#transcribe = transcribe;
  }

  static start(transcribe: DictationTranscribe): DictationSession {
    const session = new DictationSession(transcribe);
    void session.#open();
    return session;
  }

  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): DictationSessionSnapshot => this.#snapshot;

  onTranscript(listener: (text: string, end: DictationEnd) => void) {
    this.#transcriptListeners.add(listener);
    return () => {
      this.#transcriptListeners.delete(listener);
    };
  }

  /**
   * Ends the dictation with `end` (ADR 0008). Nothing is recorded while it
   * starts, so it cancels. While it finishes, `send` replaces `insert`, and
   * `insert` never replaces `send`.
   */
  stop(end: DictationEnd) {
    const phase = this.#phase;
    switch (phase.status) {
      case 'starting':
        this.cancel();
        return;
      case 'recording':
        this.#set({ ...phase, status: 'stopping', end });
        phase.recorder.stop();
        return;
      case 'stopping':
      case 'transcribing':
        if (end === 'send') {
          this.#set({ ...phase, end });
        }
        return;
      case 'ended':
      case 'failed':
        return;
    }
  }

  cancel() {
    this.#finish({ status: 'ended' });
  }

  async #open() {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      const code =
        error instanceof DOMException
          ? deviceErrorCodes.get(error.name)
          : undefined;
      if (!code) {
        throw error;
      }
      this.#finish({
        status: 'failed',
        error: new DictationError(code, { cause: error }),
      });
      return;
    }
    const { signal } = this.#abort;
    if (signal.aborted) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
      return;
    }
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.addEventListener(
      'dataavailable',
      (event) => {
        chunks.push(event.data);
      },
      { signal },
    );
    recorder.addEventListener(
      'stop',
      () => {
        const phase = this.#phase;
        if (phase.status !== 'stopping') {
          return;
        }
        void this.#transcribeClip(
          new Blob(chunks, { type: recorder.mimeType }),
          phase.end,
        );
      },
      { signal },
    );
    recorder.addEventListener(
      'error',
      (event) => {
        this.#finish({
          status: 'failed',
          error: new DictationError('interrupted', { cause: event }),
        });
      },
      { signal },
    );
    for (const track of stream.getAudioTracks()) {
      track.addEventListener(
        'ended',
        () => {
          this.#finish({
            status: 'failed',
            error: new DictationError('interrupted'),
          });
        },
        { signal },
      );
    }
    recorder.start();
    this.#set({ status: 'recording', stream, recorder });
  }

  async #transcribeClip(clip: Blob, end: DictationEnd) {
    this.#releaseDevices();
    this.#set({ status: 'transcribing', end });
    const { signal } = this.#abort;
    try {
      const { text } = await this.#transcribe(clip, { signal });
      // Only #finish leaves transcribing, and it aborts the signal.
      const phase = this.#phase;
      if (phase.status !== 'transcribing') {
        return;
      }
      for (const listener of this.#transcriptListeners) {
        listener(text, phase.end);
      }
    } catch (cause) {
      if (signal.aborted) {
        return;
      }
      this.#finish({
        status: 'failed',
        error: new DictationError('transcription-failed', { cause }),
      });
      return;
    }
    this.#finish({ status: 'ended' });
  }

  #releaseDevices() {
    const phase = this.#phase;
    if (phase.status !== 'recording' && phase.status !== 'stopping') {
      return;
    }
    if (phase.recorder.state !== 'inactive') {
      phase.recorder.stop();
    }
    for (const track of phase.stream.getTracks()) {
      track.stop();
    }
  }

  #finish(next: FinalPhase) {
    const { status } = this.#phase;
    if (status === 'ended' || status === 'failed') {
      return;
    }
    this.#abort.abort();
    this.#releaseDevices();
    this.#set(next);
  }

  #set(phase: Phase) {
    this.#phase = phase;
    this.#snapshot = snapshotOf(phase);
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
