import { toast } from '@zukhruf/shadcn';
import { useClock } from '@zukhruf/ui';
import { useEffect, useRef, useState } from 'react';

import { useGenaiMessages } from '../i18n/provider.tsx';

/**
 * Copies a value and shows its Check for `timeout`. A write the browser
 * refuses, or a page with no Clipboard API, raises one error toast in the
 * host's `<Toaster>`, as the Codex app does, and `copy` resolves to the error.
 */
export function useCopyFeedback(timeout = 2000) {
  const clock = useClock();
  const t = useGenaiMessages();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<unknown>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clock.clearTimeout(timerRef.current);
    };
  }, [clock]);

  const copy = async (value: string): Promise<Error | undefined> => {
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      toast.add({
        id: 'copy-to-clipboard-failed',
        type: 'error',
        title: t('clipboard.copyFailed'),
      });
      return error instanceof Error ? error : new Error(String(error));
    }
    setCopied(true);
    if (timerRef.current !== null) clock.clearTimeout(timerRef.current);
    timerRef.current = clock.setTimeout(() => setCopied(false), timeout);
    return undefined;
  };

  return [copied, copy] as const;
}
