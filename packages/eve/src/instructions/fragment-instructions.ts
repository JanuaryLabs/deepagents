import {
  type DynamicContext,
  defineDynamic,
  defineInstructions,
} from 'eve/instructions';

import {
  type ContextFragment,
  XmlRenderer,
  isConditionalReminder,
  isMessageFragment,
} from '@deepagents/context';

/**
 * The eve dynamic that renders context fragments as the agent's system
 * instructions, as the old engine rendered `instructions` into the system
 * prompt: one `XmlRenderer` render of the fragments, in their order. eve sends
 * it as a system message of its own on every model call while `build` returns
 * fragments, outside the history; an empty list contributes nothing.
 *
 * `build` runs before every model call, so it wraps its IO in `ctx.memo`.
 * A reminder has no place here: its `when` reads the context engine's chain,
 * which eve does not keep, so `reminderInstructions` takes its text instead.
 */
export function fragmentInstructions(
  build: (
    ctx: DynamicContext,
  ) => readonly ContextFragment[] | Promise<readonly ContextFragment[]>,
) {
  return defineDynamic(async (ctx) => {
    const fragments = await build(ctx);
    for (const fragment of fragments) {
      if (isConditionalReminder(fragment)) {
        throw new TypeError(
          'fragmentInstructions: a reminder() fragment is not a system instruction; return its text from reminderInstructions.',
        );
      }
      if (isMessageFragment(fragment)) {
        throw new TypeError(
          `fragmentInstructions: the message fragment "${fragment.name}" belongs to the conversation, not the system instructions.`,
        );
      }
    }
    const content = new XmlRenderer().render([...fragments]);
    return content === ''
      ? null
      : defineInstructions({ role: 'system', content });
  });
}
