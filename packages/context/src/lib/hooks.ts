/**
 * Claude Code-style hooks for agent lifecycle interception.
 *
 * Hooks are deterministic event handlers that fire at specific points
 * in the agent's lifecycle. Unlike prompt instructions, hooks are
 * guaranteed to execute every time their event fires.
 *
 * Events:
 * - `PreToolUse`  — Before a tool executes. Can deny or modify input.
 * - `PostToolUse` — After a tool succeeds. Observe-only.
 * - `PostToolUseFailure` — After a tool throws. Observe-only.
 * - `Stop` — When the agent finishes responding. Can deny to re-stream.
 * - `UserPromptSubmit` — Before the agent processes a user message. Can deny.
 * - `SessionStart` — When the agent first runs. Can deny.
 * - `SessionEnd` — When the agent is disposed. Observe-only.
 *
 * @example
 * ```typescript
 * const myAgent = agent({
 *   name: 'assistant',
 *   context,
 *   model,
 *   hooks: {
 *     PreToolUse: [
 *       {
 *         matcher: 'Bash',
 *         hooks: [
 *           (event) => {
 *             if (event.tool_input.command?.includes('rm -rf')) {
 *               return { decision: 'deny', reason: 'Destructive commands are blocked' };
 *             }
 *           }
 *         ]
 *       }
 *     ],
 *     PostToolUse: [
 *       {
 *         hooks: [(event) => console.log(`Tool ${event.tool_name} returned`, event.tool_response)]
 *       }
 *     ]
 *   }
 * });
 * ```
 */

// ---------------------------------------------------------------------------
// Event types — mirrors Claude Code stdin data
// ---------------------------------------------------------------------------

export interface PreToolUseEvent {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
}

export interface PostToolUseEvent {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
  tool_response: unknown;
}

export interface PostToolUseFailureEvent {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
  error: string;
  is_interrupt: boolean;
}

export interface StopEvent {
  stop_hook_active: boolean;
  last_assistant_message: string;
}

export interface UserPromptSubmitEvent {
  prompt: string;
}

export interface SessionStartEvent {
  agent_name: string;
}

export interface SessionEndEvent {
  agent_name: string;
}

// ---------------------------------------------------------------------------
// Result type — mirrors Claude Code stdout JSON
// ---------------------------------------------------------------------------

export type HookResult =
  | void
  | { continue: false; stopReason?: string }
  | {
      decision: 'allow';
      updatedInput?: Record<string, unknown>;
      additionalContext?: string;
    }
  | { decision: 'deny'; reason: string; additionalContext?: string };

// ---------------------------------------------------------------------------
// Handler and group — Claude Code's 3-level nesting
// ---------------------------------------------------------------------------

export type HookHandler<E> = (event: E) => HookResult | Promise<HookResult>;

export interface HookGroup<E> {
  matcher?: string;
  timeout?: number;
  hooks: HookHandler<E>[];
}

// ---------------------------------------------------------------------------
// Configuration — matches Claude Code settings.json shape
// ---------------------------------------------------------------------------

export interface HooksConfig {
  PreToolUse?: HookGroup<PreToolUseEvent>[];
  PostToolUse?: HookGroup<PostToolUseEvent>[];
  PostToolUseFailure?: HookGroup<PostToolUseFailureEvent>[];
  Stop?: HookGroup<StopEvent>[];
  UserPromptSubmit?: HookGroup<UserPromptSubmitEvent>[];
  SessionStart?: HookGroup<SessionStartEvent>[];
  SessionEnd?: HookGroup<SessionEndEvent>[];
}

// ---------------------------------------------------------------------------
// Event name → matcher target mapping
// ---------------------------------------------------------------------------

interface HookEventMap {
  PreToolUse: PreToolUseEvent;
  PostToolUse: PostToolUseEvent;
  PostToolUseFailure: PostToolUseFailureEvent;
  Stop: StopEvent;
  UserPromptSubmit: UserPromptSubmitEvent;
  SessionStart: SessionStartEvent;
  SessionEnd: SessionEndEvent;
}

export type HookEventName = keyof HookEventMap;

function getMatcherTarget(
  eventName: HookEventName,
  event: HookEventMap[HookEventName],
): string | undefined {
  if (
    eventName === 'PreToolUse' ||
    eventName === 'PostToolUse' ||
    eventName === 'PostToolUseFailure'
  ) {
    return (event as PreToolUseEvent).tool_name;
  }
  return undefined;
}

const PRE_HOOK_EVENTS = new Set<HookEventName>([
  'PreToolUse',
  'Stop',
  'UserPromptSubmit',
  'SessionStart',
]);

// ---------------------------------------------------------------------------
// Error
// ---------------------------------------------------------------------------

export class HookDeniedError extends Error {
  constructor(public readonly reason: string) {
    super(`Hook denied: ${reason}`);
    this.name = 'HookDeniedError';
  }
}

// ---------------------------------------------------------------------------
// Timeout helper
// ---------------------------------------------------------------------------

function withTimeout<T>(
  promise: Promise<T>,
  ms: number | undefined,
): Promise<T | void> {
  if (!ms) return promise;
  return Promise.race([
    promise,
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ]);
}

function isContinueFalse(
  result: HookResult,
): result is { continue: false; stopReason?: string } {
  return (
    result != null &&
    'continue' in result &&
    (result as { continue: boolean }).continue === false
  );
}

// ---------------------------------------------------------------------------
// Runner — analogous to runGuardrailChain()
// ---------------------------------------------------------------------------

/**
 * Run all matching hooks for an event.
 *
 * Pre-hooks (PreToolUse, Stop, UserPromptSubmit, SessionStart) run
 * sequentially — first deny or continue:false short-circuits.
 * Post-hooks (PostToolUse, PostToolUseFailure, SessionEnd) run in
 * parallel — observe only (but continue:false still kills).
 *
 * @returns The first non-void result for pre-hooks, or void for post-hooks.
 */
export async function runHooks<K extends HookEventName>(
  eventName: K,
  config: HooksConfig,
  event: HookEventMap[K],
): Promise<HookResult> {
  const groups = config[eventName] as
    | HookGroup<HookEventMap[K]>[]
    | undefined;
  if (!groups?.length) {
    return undefined;
  }

  const target = getMatcherTarget(eventName, event);
  const isPreHook = PRE_HOOK_EVENTS.has(eventName);

  if (isPreHook) {
    let collectedContext: string | undefined;
    for (const group of groups) {
      if (group.matcher && target !== undefined) {
        if (!new RegExp(group.matcher).test(target)) continue;
      }

      for (const handler of group.hooks) {
        const result = await withTimeout(
          Promise.resolve(handler(event)),
          group.timeout,
        );

        if (isContinueFalse(result)) {
          return {
            decision: 'deny',
            reason: result.stopReason ?? 'Hook terminated execution',
          };
        }
        if (result && result.decision === 'deny') {
          return result;
        }
        if (result && result.decision === 'allow') {
          if (result.updatedInput) {
            (event as PreToolUseEvent).tool_input = result.updatedInput;
          }
          if (result.additionalContext) {
            collectedContext = collectedContext
              ? collectedContext + '\n' + result.additionalContext
              : result.additionalContext;
          }
        }
      }
    }
    if (collectedContext) {
      return { decision: 'allow', additionalContext: collectedContext };
    }
    return undefined;
  }

  const groupPromises: Promise<HookResult[]>[] = [];
  for (const group of groups) {
    if (group.matcher && target !== undefined) {
      if (!new RegExp(group.matcher).test(target)) continue;
    }

    const allHandlers = Promise.all(
      group.hooks.map((handler) => handler(event)),
    );
    groupPromises.push(
      withTimeout(allHandlers, group.timeout) as Promise<HookResult[]>,
    );
  }

  const allResults = await Promise.all(groupPromises);
  let collectedContext: string | undefined;
  for (const groupResults of allResults) {
    if (!groupResults) continue;
    for (const result of groupResults) {
      if (isContinueFalse(result)) {
        return {
          decision: 'deny',
          reason: result.stopReason ?? 'Hook terminated execution',
        };
      }
      if (
        result &&
        'additionalContext' in result &&
        (result as { additionalContext?: string }).additionalContext
      ) {
        const ctx = (result as { additionalContext: string })
          .additionalContext;
        collectedContext = collectedContext
          ? collectedContext + '\n' + ctx
          : ctx;
      }
    }
  }

  if (collectedContext) {
    return { decision: 'allow', additionalContext: collectedContext };
  }
  return undefined;
}
