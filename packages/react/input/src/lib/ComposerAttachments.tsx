import { Button } from '@base-ui/react/button';
import { cn } from 'cn';
import { type ComponentPropsWithoutRef, type ReactNode, useState } from 'react';

import { useComposerContext } from './ComposerContext.ts';
import { uploadedFileMedia } from './ComposerCore.ts';
import type { ComposerState, ComposerUploadedFile } from './ComposerTypes.ts';

export type ComposerAttachmentsProps = ComponentPropsWithoutRef<'div'> & {
  'aria-label': string;
  /** Names the button that removes the attachment that `Composer.Root`'s `attachmentLabel` named `label`. */
  removeLabel: (label: string) => string;
  /** Drawn inside each remove button. */
  removeIcon: ReactNode;
};

type AttachmentPreviewProps = {
  label: string;
  name: string;
  mediaType: string;
};

type PreviewProps = AttachmentPreviewProps & { src: string };

type TilePreview =
  | (AttachmentPreviewProps & { media: 'audio' })
  | (PreviewProps & { media: 'image' | 'video' });

type RemoveProps = Pick<ComposerAttachmentsProps, 'removeLabel' | 'removeIcon'>;

/** Lists the uploaded files first, then the attached files, in number order. */
export function ComposerAttachments({
  className,
  removeLabel,
  removeIcon,
  ...props
}: ComposerAttachmentsProps) {
  const { state, attachedImages } = useComposerContext('Composer.Attachments');
  const attachments = state.imageAttachments.filter((attachment) =>
    attachedImages.has(attachment.id),
  );
  if (state.uploadedFiles.length === 0 && attachments.length === 0) {
    return null;
  }
  return (
    <div
      role="list"
      className={cn('flex flex-wrap gap-2', className)}
      {...props}
    >
      {state.uploadedFiles.map((file, index) => (
        <ComposerUploadedFileTile
          key={file.id}
          file={file}
          number={state.remoteImages.length + index + 1}
          removeLabel={removeLabel}
          removeIcon={removeIcon}
        />
      ))}
      {attachments.map((attachment) => (
        <ComposerAttachment
          key={attachment.id}
          attachment={attachment}
          removeLabel={removeLabel}
          removeIcon={removeIcon}
        />
      ))}
    </div>
  );
}

function ComposerUploadedFileTile({
  file,
  number,
  ...remove
}: { file: ComposerUploadedFile; number: number } & RemoveProps) {
  const { attachmentLabel, actions } = useComposerContext(
    'Composer.Attachments',
  );
  const media = uploadedFileMedia(file);
  const label = attachmentLabel({ media, number });
  const preview = { label, name: file.name, mediaType: file.mediaType };
  return (
    <ComposerAttachmentTile
      preview={
        media === 'audio'
          ? { ...preview, media }
          : { ...preview, media, src: file.url }
      }
      onRemove={() => actions.removeUploadedFile(file.id)}
      {...remove}
    />
  );
}

function ComposerAttachment({
  attachment: { id, media, number },
  ...remove
}: {
  attachment: ComposerState['imageAttachments'][number];
} & RemoveProps) {
  const { attachedImages, attachmentLabel, actions } = useComposerContext(
    'Composer.Attachments',
  );
  const attached = attachedImages.get(id);
  if (!attached) {
    return null;
  }
  const preview = {
    label: attachmentLabel({ media, number }),
    name: attached.file.name,
    mediaType: attached.file.type,
  };
  return (
    <ComposerAttachmentTile
      preview={
        attached.media === 'audio'
          ? { ...preview, media: attached.media }
          : { ...preview, media: attached.media, src: attached.previewUrl }
      }
      onRemove={() => actions.removeImageAttachment(id)}
      {...remove}
    />
  );
}

function ComposerAttachmentTile({
  preview,
  onRemove,
  removeLabel,
  removeIcon,
}: { preview: TilePreview; onRemove: () => void } & RemoveProps) {
  const { disabled } = useComposerContext('Composer.Attachments');
  return (
    <div role="listitem" className="relative">
      {preview.media === 'video' ? (
        <ComposerAttachedVideoTile {...preview} />
      ) : preview.media === 'audio' ? (
        <ComposerAttachedFileChip {...preview} glyph="♪" />
      ) : (
        <ComposerImagePreview {...preview} />
      )}
      <Button
        type="button"
        aria-label={removeLabel(preview.label)}
        disabled={disabled}
        onClick={onRemove}
        className="bg-background text-foreground border-border hover:bg-muted absolute -end-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border disabled:opacity-50"
      >
        {removeIcon}
      </Button>
    </div>
  );
}

function ComposerImagePreview({ label, name, mediaType, src }: PreviewProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return src === failedUrl ? (
    <ComposerAttachedFileChip
      label={label}
      name={name}
      mediaType={mediaType}
      glyph="🖼"
    />
  ) : (
    <img
      src={src}
      alt={label}
      title={name}
      className="border-border size-16 rounded-md border object-cover"
      onError={() => setFailedUrl(src)}
    />
  );
}

function ComposerAttachedVideoTile({ label, name, src }: PreviewProps) {
  const [duration, setDuration] = useState<number | null>(null);
  return (
    <div
      role="img"
      aria-label={label}
      title={name}
      className="border-border bg-muted relative size-16 overflow-hidden rounded-md border"
    >
      <video
        src={src}
        muted
        playsInline
        preload="metadata"
        className="size-full object-cover"
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
      />
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 flex items-center justify-center text-lg text-white drop-shadow"
      >
        ▶
      </span>
      {duration !== null && Number.isFinite(duration) ? (
        <span className="absolute end-0.5 bottom-0.5 rounded bg-black/70 px-1 text-[10px] leading-4 text-white">
          {formatDuration(duration)}
        </span>
      ) : null}
    </div>
  );
}

function formatDuration(seconds: number) {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function ComposerAttachedFileChip({
  label,
  name,
  mediaType,
  glyph,
}: AttachmentPreviewProps & { glyph: string }) {
  return (
    <div
      role="img"
      aria-label={label}
      title={name}
      className="border-border bg-muted text-muted-foreground flex h-16 max-w-48 flex-col justify-center gap-0.5 rounded-md border px-2 text-xs"
    >
      <span className="text-foreground truncate">
        <span aria-hidden>{glyph} </span>
        {name || label}
      </span>
      <span className="truncate">{mediaType}</span>
    </div>
  );
}
