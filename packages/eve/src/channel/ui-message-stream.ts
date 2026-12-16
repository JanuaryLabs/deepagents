import type { FinishReason, LanguageModelUsage, UIMessageChunk } from 'ai';
import type { SessionEvent } from 'eve/client';
import type { ErrorInfo, Usage } from 'eve/events';

/** eve's `Usage` has no text/reasoning split of the output tokens, so the stream drops it (#8799 R1). */
export type ChannelUsage = Omit<
  LanguageModelUsage,
  'outputTokenDetails' | 'raw'
>;

/** The message metadata the old engine sends: each step's usage and the turn's total. */
export interface ChannelMessageMetadata {
  readonly finishReason?: FinishReason;
  readonly usage?: ChannelUsage;
  readonly totalUsage?: ChannelUsage;
}

type ChannelUIMessageChunk = UIMessageChunk<ChannelMessageMetadata>;

/**
 * Translates one request's window of an eve session's events into the AI SDK UI message stream
 * that today's HTTP contract serves (ADR 0008). The stream ends when the turn pauses on an
 * interaction or settles, and stops reading `events` there, so a caller can feed a following read.
 */
export function toUIMessageStream(
  events: AsyncIterable<SessionEvent>,
  options: { readonly messageId: string },
): ReadableStream<ChannelUIMessageChunk> {
  return ReadableStream.from(translate(events, options.messageId));
}

const finishReasons: ReadonlySet<string> = new Set<FinishReason>([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'interrupted',
  'other',
]);

function isFinishReason(reason: string): reason is FinishReason {
  return finishReasons.has(reason);
}

function channelUsage(usage: Usage): ChannelUsage {
  return {
    inputTokens: usage.inputTokens,
    inputTokenDetails: {
      noCacheTokens:
        usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    },
    outputTokens: usage.outputTokens,
    totalTokens: usage.inputTokens + usage.outputTokens,
  };
}

function addUsage(total: Usage, usage: Usage): Usage {
  return {
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    cacheReadTokens: total.cacheReadTokens + usage.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + usage.cacheWriteTokens,
  };
}

/** The text the old engine stores for a thrown tool error: `String(error)`. */
function errorText(error: ErrorInfo) {
  return error.name === undefined
    ? error.message
    : `${error.name}: ${error.message}`;
}

type StreamedKind = 'text' | 'reasoning';

function isStreamedKind(kind: string | undefined): kind is StreamedKind {
  return kind === 'text' || kind === 'reasoning';
}

interface OpenPart {
  readonly kind: StreamedKind;
  streamed: string;
}

async function* translate(
  events: AsyncIterable<SessionEvent>,
  messageId: string,
): AsyncGenerator<ChannelUIMessageChunk> {
  yield { type: 'start', messageId };
  const openParts = new Map<string, OpenPart>();
  const announcedCalls = new Set<string>();
  // Control calls and tools with `label: false`, which eve's readers leave out.
  const hiddenCalls = new Set<string>();
  let inStep = false;
  let finishReason: FinishReason = 'stop';
  let total: Usage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };

  for await (const event of events) {
    switch (event.type) {
      case 'model.requested': {
        if (!('turnId' in event.data.owner)) break;
        if (inStep) yield { type: 'finish-step' };
        yield { type: 'start-step' };
        inStep = true;
        break;
      }
      case 'model.settled': {
        const reason = event.data.finishReason;
        if (reason !== undefined) {
          finishReason = isFinishReason(reason) ? reason : 'other';
        }
        break;
      }
      case 'usage.recorded': {
        if (event.data.kind !== 'model') break;
        total = addUsage(total, event.data.usage);
        yield {
          type: 'message-metadata',
          messageMetadata: {
            finishReason,
            usage: channelUsage(event.data.usage),
          },
        };
        break;
      }
      case 'content.delta': {
        const { partId, delta } = event.data;
        let part = openParts.get(partId);
        if (part === undefined) {
          const kind = event.data.kind;
          if (!isStreamedKind(kind)) break;
          part = { kind, streamed: '' };
          openParts.set(partId, part);
          yield { type: `${kind}-start`, id: partId };
        }
        if (delta.length === 0) break;
        part.streamed += delta;
        yield { type: `${part.kind}-delta`, id: partId, delta };
        break;
      }
      case 'content.completed': {
        const { partId, kind } = event.data;
        if (!isStreamedKind(kind)) break;
        const part = openParts.get(partId);
        const value =
          typeof event.data.value === 'string'
            ? event.data.value
            : (part?.streamed ?? '');
        if (part === undefined) {
          if (value.length === 0) break;
          yield { type: `${kind}-start`, id: partId };
          yield { type: `${kind}-delta`, id: partId, delta: value };
          yield { type: `${kind}-end`, id: partId };
          break;
        }
        // A progress record may be missing: the completed value carries the rest.
        if (value.startsWith(part.streamed) && value !== part.streamed) {
          yield {
            type: `${kind}-delta`,
            id: partId,
            delta: value.slice(part.streamed.length),
          };
        }
        yield { type: `${kind}-end`, id: partId };
        openParts.delete(partId);
        break;
      }
      case 'call.input': {
        const { callId, name, delta } = event.data;
        if (event.data.kind === 'control') hiddenCalls.add(callId);
        if (hiddenCalls.has(callId)) break;
        if (!announcedCalls.has(callId)) {
          if (name === undefined) break;
          announcedCalls.add(callId);
          yield {
            type: 'tool-input-start',
            toolCallId: callId,
            toolName: name,
          };
        }
        if (delta.length > 0) {
          yield {
            type: 'tool-input-delta',
            toolCallId: callId,
            inputTextDelta: delta,
          };
        }
        break;
      }
      case 'call.requested': {
        const { callId, capability, inputError } = event.data;
        if (capability.hidden === true || capability.kind === 'control') {
          hiddenCalls.add(callId);
          break;
        }
        const input = event.data.input ?? {};
        yield inputError === undefined
          ? {
              type: 'tool-input-available',
              toolCallId: callId,
              toolName: capability.name,
              input,
            }
          : {
              type: 'tool-input-error',
              toolCallId: callId,
              toolName: capability.name,
              input,
              errorText: inputError.message,
            };
        break;
      }
      case 'call.started': {
        const { callId, clearedBy } = event.data;
        if (hiddenCalls.has(callId)) break;
        if (clearedBy !== undefined && 'interactionId' in clearedBy) {
          yield {
            type: 'tool-approval-response',
            approvalId: clearedBy.interactionId,
            approved: true,
          };
        }
        break;
      }
      case 'call.progress': {
        const { callId, output } = event.data;
        if (hiddenCalls.has(callId)) break;
        yield {
          type: 'tool-output-available',
          toolCallId: callId,
          output,
          preliminary: true,
        };
        break;
      }
      case 'call.settled': {
        const { callId, outcome, cause } = event.data;
        if (hiddenCalls.has(callId)) break;
        if (outcome === 'completed') {
          yield {
            type: 'tool-output-available',
            toolCallId: callId,
            output: event.data.output ?? null,
          };
        } else if (outcome === 'rejected') {
          if (cause !== undefined && 'interactionId' in cause) {
            yield {
              type: 'tool-approval-response',
              approvalId: cause.interactionId,
              approved: false,
            };
          }
          yield { type: 'tool-output-denied', toolCallId: callId };
        } else {
          yield {
            type: 'tool-output-error',
            toolCallId: callId,
            errorText:
              event.data.error === undefined
                ? (event.data.reason ?? `Tool call ${outcome}.`)
                : errorText(event.data.error),
          };
        }
        break;
      }
      case 'interaction.opened': {
        const { interactionId, request, subject } = event.data;
        if (request.kind !== 'approval' || !('callId' in subject)) break;
        if (hiddenCalls.has(subject.callId)) break;
        yield {
          type: 'tool-approval-request',
          toolCallId: subject.callId,
          approvalId: interactionId,
        };
        break;
      }
      case 'data.emitted': {
        const { kind, id, value } = event.data;
        yield {
          type: `data-${kind}`,
          ...(id !== undefined && { id }),
          data: value,
        };
        break;
      }
      case 'turn.paused': {
        if (inStep) yield { type: 'finish-step' };
        yield {
          type: 'finish',
          finishReason: 'tool-calls',
          messageMetadata: {
            finishReason: 'tool-calls',
            totalUsage: channelUsage(total),
          },
        };
        return;
      }
      case 'turn.settled': {
        const { outcome, error } = event.data;
        // The old engine's cancelled stream ends at `abort`, with no step or turn finish.
        if (outcome === 'cancelled') {
          yield { type: 'abort' };
          return;
        }
        if (inStep) yield { type: 'finish-step' };
        if (outcome === 'failed') {
          yield {
            type: 'error',
            errorText: error === undefined ? 'Turn failed.' : error.message,
          };
          finishReason = 'error';
        }
        yield {
          type: 'finish',
          finishReason,
          messageMetadata: { finishReason, totalUsage: channelUsage(total) },
        };
        return;
      }
      // Lifecycle facts the UI stream has no chunk for, and those a newer eve adds. An approval's
      // answer reaches the stream through the call it clears or rejects.
      default:
        break;
    }
  }
}
