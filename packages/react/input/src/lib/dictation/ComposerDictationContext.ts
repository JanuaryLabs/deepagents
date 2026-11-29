import { createContext, use } from 'react';

import { useComposerContext } from '../ComposerContext.ts';
import type { DictationApi, DictationOptions } from './useDictation.ts';

export type ComposerDictation = Pick<DictationOptions, 'transcribe'>;

export const ComposerDictationContext = createContext<DictationApi | null>(
  null,
);

export function useComposerDictation(
  componentName = 'useComposerDictation',
): DictationApi {
  useComposerContext(componentName);
  const dictation = use(ComposerDictationContext);
  if (!dictation) {
    throw new Error(
      `${componentName} needs the dictation prop of Composer.Root.`,
    );
  }
  return dictation;
}
