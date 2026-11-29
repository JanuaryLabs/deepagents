import type { ComposerDictation } from './ComposerDictationContext.ts';
import { type DictationApi, useDictationSession } from './useDictation.ts';

export type ComposerDictationController = {
  api: DictationApi;
  endWithSend: () => boolean;
};

/**
 * The composer as one consumer of dictation (ADR 0009): the transcript goes
 * into the editor, and the end `send` then submits the draft (ADR 0008).
 */
export function useComposerDictationController({
  dictation,
  disabled,
  insertTranscript,
  submitDraft,
}: {
  dictation: ComposerDictation | undefined;
  disabled: boolean;
  insertTranscript: (transcript: string) => void;
  submitDraft: () => void;
}): ComposerDictationController | null {
  const session = useDictationSession({
    offered: dictation !== undefined,
    disabled,
    onTranscript: (text, end) => {
      const transcript = text.trim();
      if (transcript) {
        insertTranscript(transcript);
      }
      if (end === 'send') {
        submitDraft();
      }
    },
  });

  if (!dictation) {
    return null;
  }

  const { transcribe } = dictation;
  const { state } = session;

  function endWithSend() {
    switch (state.status) {
      case 'starting':
        session.cancel();
        return false;
      case 'recording':
      case 'finishing':
        session.stop('send');
        return true;
      case 'unavailable':
      case 'idle':
      case 'failed':
        return false;
    }
  }

  return {
    api: {
      state,
      shortcut: session.shortcut,
      start: () => {
        session.start(transcribe);
      },
      stop: session.stop,
      cancel: session.cancel,
    },
    endWithSend,
  };
}
