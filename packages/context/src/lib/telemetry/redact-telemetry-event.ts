import { isRecord } from '@ai-sdk/provider-utils';

const REDACTED = '[Redacted]';

/**
 * Hides the headers that the AI SDK still hands every integration when
 * `recordInputs` or `recordOutputs` is false. The SDK's own filter
 * (`filterTelemetryEvent`) already empties prompts, tool inputs and outputs,
 * model output, schemas and provider options, and its context allow-lists
 * drop the runtime and tool context a host did not include. It keeps the
 * call's `headers` (an `authorization` header, for one) and each model
 * response's `headers` (`set-cookie`, for one).
 */
export function redactTelemetryEvent(data: unknown): unknown {
  if (!isRecord(data)) return data;
  const hideInputs = data.recordInputs === false;
  const hideOutputs = data.recordOutputs === false;
  if (!hideInputs && !hideOutputs) return data;

  let event: unknown = { ...data };
  if (hideInputs) event = hideHeaders(event);
  if (hideOutputs) {
    event = hideResponseHeaders(event);
    event = replaceField(event, 'steps', (steps) =>
      Array.isArray(steps) ? steps.map(hideResponseHeaders) : steps,
    );
    event = replaceField(event, 'finalStep', hideResponseHeaders);
  }
  return event;
}

/** `target` with its field `key` replaced; any other value, or an object without the field, as it came. */
function replaceField(
  target: unknown,
  key: string,
  replace: (value: unknown) => unknown,
): unknown {
  if (!isRecord(target) || !Object.hasOwn(target, key)) return target;
  return { ...target, [key]: replace(target[key]) };
}

function hideHeaders(target: unknown): unknown {
  return replaceField(target, 'headers', () => REDACTED);
}

function hideResponseHeaders(target: unknown): unknown {
  return replaceField(target, 'response', hideHeaders);
}
