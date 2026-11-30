import { Button } from '@base-ui/react/button';
import type { ReactElement } from 'react';

import type { DictationApi, DictationState } from './useDictation.ts';

type ButtonRender = NonNullable<Button.Props['render']>;
type ButtonRenderProps = Parameters<
  Extract<ButtonRender, (...args: never[]) => unknown>
>[0];

export type DictationRender =
  | ReactElement
  | ((props: ButtonRenderProps, state: DictationState) => ReactElement);

export type DictationButtonProps = Omit<Button.Props, 'render' | 'onClick'> & {
  render?: DictationRender;
};

function withState(
  render: DictationRender | undefined,
  state: DictationState,
): Button.Props['render'] {
  return typeof render === 'function'
    ? (props: ButtonRenderProps) => render(props, state)
    : render;
}

/**
 * Starts a dictation (idle or failed), cancels one with `abort` while it
 * starts, and stops one with `insert` while it records, as the Codex desktop
 * app's mic button does. It never loses focus while a dictation runs, so the
 * keys of the root around it keep working: it stays enabled (`aria-busy`)
 * while starting and is `aria-disabled` while finishing. A finishing
 * dictation shows its end as `data-end`.
 */
export function DictationToggleButton({
  dictation: { state, shortcut, start, stop, cancel },
  refusesStart,
  focusableWhenDisabled,
  render,
  ...props
}: Omit<DictationButtonProps, 'disabled'> & {
  dictation: DictationApi;
  refusesStart: boolean;
}) {
  const starting = state.status === 'starting';
  const recording = state.status === 'recording';
  const finishing = state.status === 'finishing';
  const canStart =
    (state.status === 'idle' || state.status === 'failed') && !refusesStart;
  let onClick = start;
  if (recording) {
    onClick = () => stop('insert');
  } else if (starting) {
    onClick = cancel;
  }
  return (
    <Button
      {...props}
      data-status={state.status}
      data-end={finishing ? state.end : undefined}
      aria-pressed={recording}
      aria-busy={starting || undefined}
      aria-keyshortcuts={shortcut === null ? undefined : 'Control+Shift+D'}
      disabled={!starting && !recording && !canStart}
      focusableWhenDisabled={focusableWhenDisabled === true || finishing}
      onClick={onClick}
      render={withState(render, state)}
    />
  );
}

/** Ends an active dictation with abort. */
export function DictationCancelButton({
  dictation: { state, cancel },
  render,
  disabled,
  ...props
}: DictationButtonProps & { dictation: DictationApi }) {
  const active =
    state.status === 'starting' ||
    state.status === 'recording' ||
    state.status === 'finishing';
  return (
    <Button
      {...props}
      data-status={state.status}
      disabled={!active || disabled === true}
      onClick={cancel}
      render={withState(render, state)}
    />
  );
}
