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

type Finishing = Extract<DictationSessionSnapshot, { status: 'finishing' }>;

/** Each phase carries the snapshot it shows, so the snapshot stays the same object while the phase does, as `useSyncExternalStore` needs. */
type Phase =
  | { status: 'starting'; snapshot: { status: 'starting' } }
  | ({ status: 'recording'; snapshot: { status: 'recording' } } & Devices)
  | ({ status: 'stopping'; snapshot: Finishing } & Devices)
  | { status: 'transcribing'; snapshot: Finishing }
  | { status: 'ended'; snapshot: { status: 'ended' } }
  | {
      status: 'failed';
      snapshot: { status: 'failed'; error: DictationError };
    };

type FinalPhase = Extract<Phase, { status: 'ended' | 'failed' }>;

const deviceErrorCodes = new Map<string, DictationErrorCode>([
  ['NotAllowedError', 'permission-denied'],
  ['NotFoundError', 'no-microphone'],
  ['NotReadableError', 'microphone-in-use'],
]);

/**
 * One dictation attempt, from the start to its end: the microphone, the
 * recorder, the transcription of the clip, and the one abort that drops them.
 */
export class DictationSession {
  #phase: Phase = { status: 'starting', snapshot: { status: 'starting' } };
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

  readonly getSnapshot = (): DictationSessionSnapshot => this.#phase.snapshot;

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
        this.#set({
          ...phase,
          status: 'stopping',
          snapshot: { status: 'finishing', end },
        });
        phase.recorder.stop();
        return;
      case 'stopping':
      case 'transcribing':
        if (end === 'send') {
          this.#set({ ...phase, snapshot: { status: 'finishing', end } });
        }
        return;
      case 'ended':
      case 'failed':
        return;
    }
  }

  cancel() {
    this.#finish({ status: 'ended', snapshot: { status: 'ended' } });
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
      this.#fail(new DictationError(code, { cause: error }));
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
          phase.snapshot.end,
        );
      },
      { signal },
    );
    recorder.addEventListener(
      'error',
      (event) => {
        this.#fail(new DictationError('interrupted', { cause: event }));
      },
      { signal },
    );
    for (const track of stream.getAudioTracks()) {
      track.addEventListener(
        'ended',
        () => {
          this.#fail(new DictationError('interrupted'));
        },
        { signal },
      );
    }
    recorder.start();
    this.#set({
      status: 'recording',
      snapshot: { status: 'recording' },
      stream,
      recorder,
    });
  }

  async #transcribeClip(clip: Blob, end: DictationEnd) {
    this.#releaseDevices();
    this.#set({
      status: 'transcribing',
      snapshot: { status: 'finishing', end },
    });
    const { signal } = this.#abort;
    try {
      const { text } = await this.#transcribe(clip, { signal });
      // Only #finish leaves transcribing, and it aborts the signal.
      const phase = this.#phase;
      if (phase.status !== 'transcribing') {
        return;
      }
      for (const listener of this.#transcriptListeners) {
        listener(text, phase.snapshot.end);
      }
    } catch (cause) {
      if (signal.aborted) {
        return;
      }
      this.#fail(new DictationError('transcription-failed', { cause }));
      return;
    }
    this.#finish({ status: 'ended', snapshot: { status: 'ended' } });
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

  #fail(error: DictationError) {
    this.#finish({ status: 'failed', snapshot: { status: 'failed', error } });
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
    for (const listener of this.#listeners) {
      listener();
    }
  }
}
