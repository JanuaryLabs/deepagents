import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
} from '@zukhruf/shadcn';
import { ImageIcon, ImageOffIcon } from 'lucide-react';
import {
  type ComponentProps,
  createContext,
  use,
  useEffect,
  useState,
} from 'react';
import { type DefaultComponents, defaultComponents } from 'streamdown';

import { useGenaiMessages } from '../i18n/provider.tsx';

/**
 * The host's verdict on a remote image URL the model wrote, as the Codex
 * desktop app asks its URL safety service: `safe` loads it, `unsafe` loads it
 * once the user confirms, `blocked` never loads it.
 */
export type ImageUrlCheck = (
  url: string,
  signal: AbortSignal,
) => Promise<'safe' | 'unsafe' | 'blocked'>;

export const ImageUrlCheckContext = createContext<ImageUrlCheck | undefined>(
  undefined,
);

type ImageProps = ComponentProps<DefaultComponents['img']>;

const REMOTE_SRC = /^(?:https?:|\/\/)/i;
const HTTP_SRC = /^http:/i;
const DATA_SRC = /^data:/i;
// The inline images the Codex desktop app draws from an answer.
const RASTER_DATA_SRC = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i;

/**
 * An image in a model answer. A src on another host is fetched only when the
 * host's check calls it safe or the user confirms it, so text the model was
 * told to write cannot send data out in an image URL on page view.
 */
export function MarkdownImage(props: ImageProps) {
  const { src, alt } = props;
  if (typeof src !== 'string') return <defaultComponents.img {...props} />;
  if (REMOTE_SRC.test(src)) {
    return <RemoteImage key={src} {...props} src={src} />;
  }
  if (DATA_SRC.test(src) && !RASTER_DATA_SRC.test(src)) {
    return <UnavailableImage alt={alt} />;
  }
  return <defaultComponents.img {...props} />;
}

type RemoteImageState = 'checking' | 'unverified' | 'unavailable' | 'loaded';

function RemoteImage(props: ImageProps & { src: string }) {
  const { src, alt } = props;
  const check = use(ImageUrlCheckContext);
  const checkable = check !== undefined && !HTTP_SRC.test(src);
  const [state, setState] = useState<RemoteImageState>(
    checkable ? 'checking' : 'unavailable',
  );

  useEffect(() => {
    if (!checkable) return;
    const controller = new AbortController();
    check(src, controller.signal).then(
      (verdict) => {
        if (controller.signal.aborted) return;
        if (verdict === 'safe') {
          setState('loaded');
        } else if (verdict === 'unsafe') {
          setState('unverified');
        } else {
          setState('unavailable');
        }
      },
      () => {
        if (!controller.signal.aborted) setState('unavailable');
      },
    );
    return () => controller.abort();
  }, [check, checkable, src]);

  switch (state) {
    case 'checking':
      return null;
    case 'loaded':
      return <defaultComponents.img {...props} />;
    case 'unverified':
      return <UnverifiedImage src={src} onLoad={() => setState('loaded')} />;
    case 'unavailable':
      return <UnavailableImage alt={alt} />;
  }
}

const placeholderClassName =
  'text-muted-foreground inline-flex items-center gap-1.5 align-middle text-xs';

function UnavailableImage({ alt }: { alt: string | undefined }) {
  const t = useGenaiMessages();
  return (
    <span className={placeholderClassName}>
      <ImageOffIcon aria-hidden className="size-4 shrink-0" />
      {alt === undefined || alt === '' ? t('image.unavailable') : alt}
    </span>
  );
}

function UnverifiedImage({ src, onLoad }: { src: string; onLoad: () => void }) {
  const t = useGenaiMessages();
  const { host } = new URL(src, window.location.href);
  return (
    <span className={placeholderClassName}>
      <ImageIcon aria-hidden className="size-4 shrink-0" />
      {t('image.unverified')}
      <AlertDialog>
        <AlertDialogTrigger render={<Button size="xs" variant="outline" />}>
          {t('image.load')}
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('image.loadFrom', { host })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('image.loadPrivacy')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p dir="ltr" className="font-mono text-xs break-all">
            {src}
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('image.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={onLoad}>
              {t('image.load')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </span>
  );
}
