import {
  type ProviderMetadata,
  type ToolSet,
  type UIMessage,
  getToolName,
  isToolUIPart,
} from 'ai';

type Parts = UIMessage['parts'];

/** Gives each call that never settled the result `aborted`, as Codex does (`core/src/context_manager/normalize.rs`). */
export function closeUnfinishedCalls(parts: Parts): Parts {
  return parts.flatMap((part): Parts => {
    if (!isToolUIPart(part)) return [part];
    switch (part.state) {
      case 'output-error':
      case 'output-denied':
        return [part];
      case 'input-streaming':
        return [];
      case 'output-available': {
        if (part.preliminary !== true) return [part];
        const failed = {
          ...part,
          state: 'output-error' as const,
          errorText: 'aborted',
          output: undefined,
        };
        delete failed.output;
        delete failed.preliminary;
        return [failed];
      }
      default: {
        // An output-error part may only carry an approval that was granted.
        const { approval, ...pending } = part;
        return [
          {
            ...pending,
            state: 'output-error',
            errorText: 'aborted',
            ...(approval?.approved === true
              ? { approval: { ...approval, approved: true } }
              : {}),
          },
        ];
      }
    }
  });
}

/**
 * Gives the result `aborted` to each call that the runtime alone would have
 * answered, in a step that was interrupted or failed before its tool ran.
 * A call that waits for an approval, or whose tool has no `execute`, stays as
 * it is, because a person or the client still answers it.
 */
export function closeCallsNotRun(parts: Parts, tools: ToolSet): Parts {
  return parts.flatMap((part) => {
    if (
      !isToolUIPart(part) ||
      (part.state !== 'input-available' && part.state !== 'approval-responded')
    ) {
      return [part];
    }
    const name = getToolName(part);
    return Object.hasOwn(tools, name) && tools[name].execute
      ? closeUnfinishedCalls([part])
      : [part];
  });
}

/**
 * Drops what refers to an item of a step that did not finish: OpenAI may not
 * have stored the item, and a reference to an item it lacks fails the next
 * request. A stop while a tool runs comes after OpenAI completed its response,
 * but the step did not finish, so its references are dropped all the same.
 *
 * A hosted tool's part goes as a whole, because `@ai-sdk/openai` refers to its
 * item by the tool call id when the part has no item id. A text cut before its
 * first word goes too: it would be sent as an empty message.
 *
 * Pass the parts of the unfinished step only: those of a finished step are
 * stored as they are, an empty text included.
 */
export function withoutProviderItems(parts: Parts): Parts {
  return parts
    .filter((part) =>
      isToolUIPart(part)
        ? part.providerExecuted !== true
        : part.type !== 'text' || part.text !== '',
    )
    .map((part) => {
      if (isToolUIPart(part)) {
        return {
          ...part,
          ...(part.callProviderMetadata && {
            callProviderMetadata: withoutItemId(part.callProviderMetadata),
          }),
          ...('resultProviderMetadata' in part &&
            part.resultProviderMetadata && {
              resultProviderMetadata: withoutItemId(
                part.resultProviderMetadata,
              ),
            }),
        };
      }
      if ('providerMetadata' in part && part.providerMetadata) {
        return {
          ...part,
          providerMetadata: withoutItemId(part.providerMetadata),
        };
      }
      return part;
    });
}

function withoutItemId(metadata: ProviderMetadata): ProviderMetadata {
  return Object.fromEntries(
    Object.entries(metadata).map(([provider, entry]) => {
      const kept = { ...entry };
      delete kept.itemId;
      return [provider, kept];
    }),
  );
}
