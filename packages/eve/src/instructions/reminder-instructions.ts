import {
  type DynamicContext,
  defineDynamic,
  defineInstructions,
} from 'eve/instructions';

import {
  type ContextFragment,
  XmlRenderer,
  isFragment,
  synthesizeReminderMessage,
} from '@deepagents/context';

/** A reminder's text, or a fragment rendered to XML as `reminder()` renders one. */
export type ReminderContent = string | ContextFragment;

/**
 * The eve dynamic that hands the model reminders as one user message, each
 * text in its own `<system-reminder>` tag, the shape of the old engine's
 * synthetic reminder message. It is an eve user instruction, so it joins the
 * history only when its content changes: ahead of the turn's input before the
 * turn's first model call, at the current position during a turn. An empty
 * list contributes nothing and resets that tracking, so the same reminders
 * returned later join again; history already written stays.
 *
 * `build` decides which reminders fire, from eve's session (`ctx.turn`,
 * `ctx.view` and its selectors), as a `reminder()`'s `when` did from the
 * context engine's chain. It runs before every model call, so it wraps its IO
 * in `ctx.memo`.
 */
export function reminderInstructions(
  build: (
    ctx: DynamicContext,
  ) => readonly ReminderContent[] | Promise<readonly ReminderContent[]>,
) {
  return defineDynamic(async (ctx) => {
    const reminders = await build(ctx);
    if (reminders.length === 0) return null;
    const renderer = new XmlRenderer();
    const message = synthesizeReminderMessage(
      reminders.map((reminder) =>
        isFragment(reminder) ? renderer.render([reminder]) : reminder,
      ),
      ctx.now.getTime(),
    );
    return defineInstructions({
      role: 'user',
      content: message.parts
        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
        .join('\n'),
    });
  });
}
