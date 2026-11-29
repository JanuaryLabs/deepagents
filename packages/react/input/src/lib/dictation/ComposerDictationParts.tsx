import { useComposerContext } from '../ComposerContext.ts';
import { useComposerDictation } from './ComposerDictationContext.ts';
import {
  type DictationButtonProps,
  DictationCancelButton,
  DictationToggleButton,
} from './DictationButtons.tsx';

export type ComposerDictateProps = DictationButtonProps;

export type ComposerCancelDictationProps = ComposerDictateProps;

export function ComposerDictate({ disabled, ...props }: ComposerDictateProps) {
  const { disabled: rootDisabled } = useComposerContext('Composer.Dictate');
  const dictation = useComposerDictation('Composer.Dictate');
  return (
    <DictationToggleButton
      {...props}
      dictation={dictation}
      refusesStart={disabled === true || rootDisabled}
    />
  );
}

export function ComposerCancelDictation(props: ComposerCancelDictationProps) {
  const dictation = useComposerDictation('Composer.CancelDictation');
  return <DictationCancelButton {...props} dictation={dictation} />;
}
