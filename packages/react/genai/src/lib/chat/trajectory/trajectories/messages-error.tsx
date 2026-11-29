import { Button } from '@zukhruf/shadcn';
import { APICallError } from 'ai';
import type { ReactNode } from 'react';

import {
  type GenaiTranslate,
  useGenaiMessages,
} from '../../../i18n/provider.tsx';
import { TurnRefusedError } from '../../turn-refused-error.ts';

function errorSentence(error: Error, t: GenaiTranslate) {
  const refused = TurnRefusedError.isInstance(error);
  const failed = refused ? error.cause : error;
  if (APICallError.isInstance(failed) && failed.statusCode === 429) {
    return t('chat.errorRateLimited');
  }
  return refused ? t('chat.errorRefused') : t('chat.error');
}

/**
 * The chat's error. Try again shows with `onRetry`, except for a refused turn
 * whose message left the chat: a retry would ask again for the answer before
 * it.
 */
export function MessagesError({
  error,
  onRetry,
  children,
}: {
  error?: Error;
  onRetry?: () => void;
  /** Draws the host's own text from the error; `undefined` keeps the catalog sentence. */
  children?: (error: Error) => ReactNode | undefined;
}) {
  const t = useGenaiMessages();
  if (!error) return null;
  const hostText = children?.(error);
  return (
    <div className="mt-3 flex justify-start">
      <div className="max-w-[80%] space-y-2">
        <div role="alert" className="text-destructive text-sm">
          {hostText === undefined ? errorSentence(error, t) : hostText}
        </div>
        {onRetry && !(TurnRefusedError.isInstance(error) && error.withdrawn) ? (
          <Button type="button" onClick={onRetry} size="sm" variant="outline">
            {t('chat.retry')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
