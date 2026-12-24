import type { ComposerDraftSource } from './ComposerTypes.ts';

const STORAGE_KEY_PREFIX = 'composer-draft:v1:';

// Module scope, as localStorage is: the host clears from outside any composer, and a send settling after its composer unmounted must still hear the clear.
const draftClearListeners = new Set<() => void>();

/**
 * Removes every draft a `Composer.Root` with a `draftKey` stored on this
 * device, empties every mounted composer, its prompt history, kill buffer and
 * undo history included, and drops the draft of a send that settles
 * afterwards, as the Codex desktop app wipes its composer drafts and prompt
 * history at logout. Call it when the user signs out.
 */
export function clearStoredDrafts() {
  for (const storageKey of Object.keys(localStorage)) {
    if (storageKey.startsWith(STORAGE_KEY_PREFIX)) {
      localStorage.removeItem(storageKey);
    }
  }
  for (const listener of draftClearListeners) {
    listener();
  }
}

/**
 * Calls `listener` on each `clearStoredDrafts()`, after the stored drafts are
 * removed, so a host can drop what it holds of the previous user's words, such
 * as a refused turn it would give back to a composer. Returns the unsubscribe.
 */
export function onStoredDraftsCleared(listener: () => void) {
  draftClearListeners.add(listener);
  return () => {
    draftClearListeners.delete(listener);
  };
}

export function readStoredDraft(key: string): ComposerDraftSource | null {
  const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}${key}`);
  if (raw === null || raw === '') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isComposerDraftSource(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeStoredDraft(
  key: string,
  source: ComposerDraftSource | null,
) {
  const storageKey = `${STORAGE_KEY_PREFIX}${key}`;
  if (!source || isEmptyDraftSource(source)) {
    localStorage.removeItem(storageKey);
    return;
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify(source));
  } catch (error) {
    // Quota exhaustion or privacy mode: the draft just won't survive a reload.
    if (!(
      error instanceof DOMException && error.name === 'QuotaExceededError'
    )) {
      throw error;
    }
  }
}

function isEmptyDraftSource(source: ComposerDraftSource) {
  return (
    !source.persistedPrompt.trim() &&
    source.uploadedFiles.length === 0 &&
    source.pendingPastes.length === 0
  );
}

function isComposerDraftSource(value: unknown): value is ComposerDraftSource {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) =>
      ['persistedPrompt', 'uploadedFiles', 'pendingPastes'].includes(key),
    ) &&
    typeof value.persistedPrompt === 'string' &&
    Array.isArray(value.uploadedFiles) &&
    Array.isArray(value.pendingPastes)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
