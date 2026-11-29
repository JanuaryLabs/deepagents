import type { ComposerDraftSource } from './ComposerTypes.ts';

const STORAGE_KEY_PREFIX = 'composer-draft:v1:';

export function readStoredDraft(key: string): ComposerDraftSource | null {
  const raw = localStorage.getItem(`${STORAGE_KEY_PREFIX}${key}`);
  if (!raw) {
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
    source.remoteImages.length === 0 &&
    source.uploadedFiles.length === 0 &&
    source.pendingPastes.length === 0
  );
}

function isComposerDraftSource(value: unknown): value is ComposerDraftSource {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) =>
      [
        'persistedPrompt',
        'remoteImages',
        'uploadedFiles',
        'pendingPastes',
      ].includes(key),
    ) &&
    typeof value.persistedPrompt === 'string' &&
    Array.isArray(value.remoteImages) &&
    Array.isArray(value.uploadedFiles) &&
    Array.isArray(value.pendingPastes)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
