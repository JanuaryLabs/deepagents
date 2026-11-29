import { type ComponentPropsWithoutRef, createContext, use } from 'react';

import {
  type DictationButtonProps,
  DictationCancelButton,
  DictationToggleButton,
} from './DictationButtons.tsx';
import {
  type DictationApi,
  type DictationOptions,
  stopDictationOnEscape,
  toggleDictationOnShortcut,
  useDictation,
} from './useDictation.ts';

export type DictationRootProps = DictationOptions &
  Omit<ComponentPropsWithoutRef<'div'>, keyof DictationOptions>;

export type DictationToggleProps = DictationButtonProps;

export type DictationCancelProps = DictationToggleProps;

const DictationContext = createContext<{
  dictation: DictationApi;
  disabled: boolean;
} | null>(null);

function useDictationRoot(componentName: string) {
  const root = use(DictationContext);
  if (!root) {
    throw new Error(`${componentName} must be used inside Dictation.Root.`);
  }
  return root;
}

export function useDictationContext(componentName: string): DictationApi {
  return useDictationRoot(componentName).dictation;
}

/**
 * A `div` around the field and its dictation parts: its keys are the
 * dictation's while focus is inside it.
 */
function DictationRoot({
  transcribe,
  onTranscript,
  disabled,
  onKeyDownCapture,
  onKeyDown,
  ...props
}: DictationRootProps) {
  const dictation = useDictation({ transcribe, onTranscript, disabled });
  return (
    <DictationContext value={{ dictation, disabled: disabled === true }}>
      <div
        data-slot="dictation"
        {...props}
        onKeyDownCapture={(event) => {
          onKeyDownCapture?.(event);
          toggleDictationOnShortcut(event, dictation);
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          stopDictationOnEscape(event, dictation);
        }}
      />
    </DictationContext>
  );
}

function DictationToggle({ disabled, ...props }: DictationToggleProps) {
  const root = useDictationRoot('Dictation.Toggle');
  return (
    <DictationToggleButton
      {...props}
      dictation={root.dictation}
      refusesStart={disabled === true || root.disabled}
    />
  );
}

function DictationCancel(props: DictationCancelProps) {
  const { dictation } = useDictationRoot('Dictation.Cancel');
  return <DictationCancelButton {...props} dictation={dictation} />;
}

export const Dictation = {
  Root: DictationRoot,
  Toggle: DictationToggle,
  Cancel: DictationCancel,
} as const;
