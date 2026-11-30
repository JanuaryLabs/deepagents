import {
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useState,
  useSyncExternalStore,
} from 'react';

import type { DictationError } from './DictationError.ts';
import {
  type DictationEnd,
  DictationSession,
  type DictationTranscribe,
} from './DictationSession.ts';
import { MicrophonePermission } from './MicrophonePermission.ts';

export type { DictationEnd };

export type DictationOptions = {
  transcribe: DictationTranscribe;
  onTranscript: (text: string, end: DictationEnd) => void;
  disabled?: boolean;
};

/**
 * The key that starts and stops a dictation, as the Codex desktop app's
 * browser build binds it: Ctrl+Shift+D on macOS and nothing elsewhere, where
 * Chrome's Ctrl+Shift+D bookmarks all tabs.
 */
export type DictationShortcut = '⌃⇧D';

export type DictationState =
  | { status: 'unavailable'; reason: 'unsupported' | 'blocked' }
  | { status: 'idle' }
  | { status: 'starting' }
  | { status: 'recording' }
  | { status: 'finishing'; end: DictationEnd }
  | { status: 'failed'; error: DictationError };

export type DictationApi = {
  state: DictationState;
  /** `null` where the platform binds no dictation key. */
  shortcut: DictationShortcut | null;
  start: () => void;
  stop: (end: DictationEnd) => void;
  cancel: () => void;
};

const subscribeToNothing = () => () => undefined;
const getNoSession = () => null;
const getUnknownPermission = () => 'unknown' as const;
const getShortcut = (): DictationShortcut | null =>
  navigator.platform.startsWith('Mac') ? '⌃⇧D' : null;
// The server cannot know the platform; the client renders it after hydration.
const getServerShortcut = () => null;

/**
 * The dictation shortcut, in the capture phase so that it acts before the
 * field's own keys (the editor binds Ctrl+D). Matched on `code`, so an
 * Arabic layout presses the same key. While a dictation starts or records it
 * stops with `insert`; otherwise it starts one.
 */
export function toggleDictationOnShortcut(
  event: KeyboardEvent,
  { state, shortcut, start, stop }: DictationApi,
) {
  if (
    shortcut === null ||
    event.defaultPrevented ||
    event.code !== 'KeyD' ||
    !event.ctrlKey ||
    !event.shiftKey ||
    event.metaKey ||
    event.altKey
  ) {
    return;
  }
  switch (state.status) {
    case 'starting':
    case 'recording':
      event.preventDefault();
      stop('insert');
      return;
    case 'idle':
    case 'failed':
      event.preventDefault();
      start();
      return;
    case 'unavailable':
    case 'finishing':
      return;
  }
}

/**
 * Esc stops a dictation and keeps its text, as in the Codex desktop app (ADR
 * 0008). While the text is prepared Esc is used up and changes nothing. A used
 * Esc stops propagating; any other Esc passes through. `Dictation.Root` calls
 * it in the capture phase, so a popup inside the Root gets Esc only once the
 * dictation is done with it (ADR 0012); `Composer.Root` calls it in the bubble
 * phase, so its own popups close first (ADR 0011).
 */
export function stopDictationOnEscape(
  event: KeyboardEvent,
  { state, stop }: DictationApi,
) {
  if (event.defaultPrevented || event.key !== 'Escape') {
    return;
  }
  switch (state.status) {
    case 'starting':
    case 'recording':
      event.preventDefault();
      event.stopPropagation();
      stop('insert');
      return;
    case 'finishing':
      event.preventDefault();
      event.stopPropagation();
      return;
    case 'unavailable':
    case 'idle':
    case 'failed':
      return;
  }
}

/**
 * The sessions of one dictation control. `offered` is false only for a
 * composer whose host passes no `dictation`: no permission query runs, and an
 * active session ends.
 */
export function useDictationSession({
  offered,
  disabled,
  onTranscript,
}: {
  offered: boolean;
  disabled: boolean;
  onTranscript: (text: string, end: DictationEnd) => void;
}) {
  const supported =
    'MediaRecorder' in globalThis && 'mediaDevices' in navigator;
  const [permission] = useState(() => new MicrophonePermission());
  const permissionState = useSyncExternalStore(
    offered && supported ? permission.subscribe : subscribeToNothing,
    permission.getSnapshot,
    getUnknownPermission,
  );
  const [session, setSession] = useState<DictationSession | null>(null);
  const snapshot = useSyncExternalStore(
    session ? session.subscribe : subscribeToNothing,
    session ? session.getSnapshot : getNoSession,
    getNoSession,
  );
  const shortcut = useSyncExternalStore(
    subscribeToNothing,
    getShortcut,
    getServerShortcut,
  );
  const deliverTranscript = useEffectEvent(
    (text: string, end: DictationEnd) => {
      onTranscript(text, end);
    },
  );

  useEffect(() => {
    if (!session) {
      return;
    }
    const unsubscribe = session.onTranscript((text, end) => {
      deliverTranscript(text, end);
    });
    return () => {
      unsubscribe();
      session.cancel();
    };
  }, [session]);

  useEffect(() => {
    if (disabled || !offered) {
      session?.cancel();
    }
  }, [disabled, offered, session]);

  const state = currentState();
  const active =
    state.status === 'starting' ||
    state.status === 'recording' ||
    state.status === 'finishing';

  function currentState(): DictationState {
    if (!supported) {
      return { status: 'unavailable', reason: 'unsupported' };
    }
    switch (snapshot?.status) {
      case 'starting':
      case 'recording':
        return { status: snapshot.status };
      case 'finishing':
        return snapshot;
      case 'ended':
      case 'failed':
      case undefined:
        break;
    }
    if (permissionState === 'denied') {
      return { status: 'unavailable', reason: 'blocked' };
    }
    if (snapshot?.status === 'failed') {
      return { status: 'failed', error: snapshot.error };
    }
    return { status: 'idle' };
  }

  function start(transcribe: DictationTranscribe) {
    if (disabled || active || state.status === 'unavailable') {
      return false;
    }
    setSession(DictationSession.start(transcribe));
    return true;
  }

  function stop(end: DictationEnd) {
    session?.stop(end);
  }

  function cancel() {
    session?.cancel();
  }

  return { state, shortcut, start, stop, cancel };
}

export function useDictation({
  transcribe,
  onTranscript,
  disabled,
}: DictationOptions): DictationApi {
  const dictation = useDictationSession({
    offered: true,
    disabled: disabled === true,
    onTranscript,
  });
  return {
    state: dictation.state,
    shortcut: dictation.shortcut,
    start: () => {
      dictation.start(transcribe);
    },
    stop: dictation.stop,
    cancel: dictation.cancel,
  };
}
