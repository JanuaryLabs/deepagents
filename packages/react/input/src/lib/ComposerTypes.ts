import type { ReactNode } from 'react';

export type TokenKind =
  'slash-command' | 'mention' | 'image' | 'paste' | 'link' | 'rich-link';

export type ComposerPopupTrigger = string;

export type ActivePopup = {
  trigger: ComposerPopupTrigger;
  query: string;
  selectedIndex: number;
};

export type ComposerDropTransfer = Pick<DataTransfer, 'files' | 'getData'>;

export type ComposerTextElement = {
  id: string;
  kind: TokenKind;
  label: string;
  range: { start: number; end: number };
  detail?: string;
  metadata?: ComposerRichLinkMetadata;
};

export type ComposerRichLinkMetadata = {
  title?: string;
  description?: string;
  siteName?: string;
  domain?: string;
  imageUrl?: string;
  faviconUrl?: string;
};

export type ComposerItemBinding = {
  id: string;
  trigger: string;
  value: string;
  payload?: unknown;
  persistsAs?: string;
};

export type ComposerPendingPaste = {
  id: string;
  placeholder: string;
  content: string;
};

export type ComposerRemoteImage = {
  id: string;
  url: string;
};

/**
 * A file the host already stores, such as an upload a refused send gives back:
 * drawn as an attachment, sent again by reference and never uploaded again.
 * `id` is the host's id for it, unique in the composer.
 */
export type ComposerUploadedFile = {
  id: string;
  name: string;
  mediaType: ComposerMediaType;
  size: number;
  url: string;
};

export type ComposerInitialDraft = {
  text?: string;
  elements?: ComposerTextElement[];
  mentionBindings?: ComposerItemBinding[];
  remoteImages?: ComposerRemoteImage[];
  remoteImageUrls?: string[];
  uploadedFiles?: ComposerUploadedFile[];
  pendingPastes?: ComposerPendingPaste[];
};

/**
 * A sent prompt the history recalls. Uploaded files stay out: a recall can
 * land in another chat, where the host's files are not the chat's.
 */
export type ComposerHistoryEntry = {
  persistedPrompt: string;
  remoteImages: ComposerRemoteImage[];
  pendingPastes: ComposerPendingPaste[];
};

export type ComposerDraftSource = ComposerHistoryEntry & {
  uploadedFiles: ComposerUploadedFile[];
};

export type ComposerState = {
  text: string;
  cursor: number;
  elements: ComposerTextElement[];
  mentionBindings: ComposerItemBinding[];
  imageAttachments: Array<{
    id: string;
    placeholder: string;
    media: ComposerAttachmentMedia;
    /** The attachment's place among the prompt's images, videos and audio, remote images and uploaded files first; the `N` of its placeholder. */
    number: number;
  }>;
  remoteImages: ComposerRemoteImage[];
  uploadedFiles: ComposerUploadedFile[];
  pendingPastes: ComposerPendingPaste[];
  selectedRemoteImageId: string | null;
  isTaskRunning: boolean;
  queueSubmissions: boolean;
  error: string | null;
  reverseSearch: string | null;
  shortcutsOpen: boolean;
  history: ComposerHistoryEntry[];
  historyCursor: number | null;
  killBuffer: string;
};

export type ComposerVisibility =
  'always' | 'hidden' | 'before-interaction' | 'after-interaction';

export type ComposerItem = {
  id: string;
  value: string;
  label: string;
  detail: string;
  atomic: boolean;
  icon?: ReactNode;
  payload?: unknown;
  expandsTo?: string;
  persistsAs?: string;
  supportsArgs?: boolean;
  aliases?: string[];
  searchTerms?: string[];
  visibility?: ComposerVisibility;
  availability?: 'enabled' | 'disabled';
};

export type ComposerItemEntry = ComposerItem & { trigger: string };

export type ComposerTriggerSets = {
  commandTriggers: string[];
  mentionTriggers: string[];
};

export type ComposerSuggestion = ComposerItemEntry;

/** Top-level media type of an attached file; it names the `[Image #N]`, `[Video #N]`, or `[Audio #N]` placeholder. */
export type ComposerAttachmentMedia = 'image' | 'video' | 'audio';

/** Names an attachment to the user: its token in the editor, its preview, its remove button and the alert for its missing file. The `[Image #N]` placeholder the model reads keeps its own words. */
export type ComposerAttachmentLabel = (attachment: {
  media: ComposerAttachmentMedia;
  number: number;
}) => string;

/** Names a pasted block to the user in the editor; `chars` counts its characters. The `[Pasted Content N chars]` placeholder keeps its own words, and the send expands it to the pasted text. */
export type ComposerPastedTextLabel = (paste: { chars: number }) => string;

/** A media type the Composer attaches: an exact type such as `image/png`, or a whole family such as `image/*`. */
export type ComposerMediaType = `${ComposerAttachmentMedia}/${string}`;

/** Refuses an attachment of more than `maxBytes` bytes with the host's `message`; `name` is undefined for a file without one. */
export type ComposerFileSizeLimit = {
  maxBytes: number;
  message: (file: { name: string | undefined; maxBytes: number }) => string;
};

/** What the Composer takes: the media types it attaches, the size an attachment may have, and the words for a file it refuses. */
export type ComposerFilePolicy = {
  acceptedMediaTypes: readonly ComposerMediaType[] | undefined;
  fileSizeLimit: ComposerFileSizeLimit | undefined;
  unsupportedFileMessage: (file: { name: string | undefined }) => string;
};

/** What the Composer does with a file: attach its bytes, write an `@name` mention, or refuse it with the sentence that says why. */
export type ComposerFileDisposition =
  | { kind: 'attach' }
  | { kind: 'mention' }
  | { kind: 'refuse'; message: string };

export type ComposerSubmissionItem =
  | { type: 'text'; text: string; textElements: ComposerTextElement[] }
  | {
      type: 'image';
      placeholder: string;
      file: File;
    }
  | {
      type: 'video';
      placeholder: string;
      file: File;
    }
  | {
      type: 'audio';
      placeholder: string;
      file: File;
    }
  | { type: 'remote_image'; url: string }
  | { type: 'uploaded_file'; file: ComposerUploadedFile }
  | { type: 'link'; text: string; href: string }
  | {
      type: 'rich_link';
      text: string;
      href: string;
      metadata?: ComposerRichLinkMetadata;
    }
  | {
      type: 'item';
      id: string;
      trigger: string;
      value: string;
      payload?: unknown;
    };

export type ComposerSubmission = {
  id: string;
  at: string;
  mode: 'submitted' | 'queued' | 'command' | 'command-with-args';
  prompt: string;
  persistedPrompt: string;
  action?: string;
  command?: string;
  args?: string;
  items: ComposerSubmissionItem[];
  /** The files the host already stores, in number order, before `files`. */
  uploadedFiles: ComposerUploadedFile[];
  /** The `File` of each `image`, `video` and `audio` item, in placeholder order: `[Image #1]` first. */
  files: File[];
};

export type CreateComposerStateOptions = {
  initialDraft?: ComposerInitialDraft;
  text?: string;
  slashCommands?: ComposerItemEntry[];
  mentionCandidates?: ComposerItemEntry[];
  commandTriggers?: string[];
  remoteImageUrls?: string[];
  isTaskRunning?: boolean;
  queueSubmissions?: boolean;
};
