import type {
  AgentStep,
  ObservationResult,
  Step,
  Trajectory,
} from '../atif.ts';
import { walkSteps } from '../steps.ts';

/** Where a signal is: the trajectory that holds its step (a subagent's own id for a subagent), and the step. */
interface Located {
  readonly trajectoryId: string;
  readonly stepId: number;
}

/** A hook refused a tool call: Claude Code's `permissionDecision` names a hook as the reason. */
export interface ClaudeCodeHookRefusal extends Located {
  readonly kind: 'hook_refusal';
  readonly toolCallId: string;
  readonly tool: string;
  /** The hook event that refused, from `reasonCode` `hook:<event>`: `PreToolUse`, … */
  readonly event: string;
  /** The hook's own words: the result text after `<event>:<tool> hook error: `. */
  readonly reason: string;
}

/**
 * Claude Code's `toolDenialKind` (CLI 2.1.335). The CLI adds kinds over time,
 * so any other string can appear.
 */
export type ClaudeCodeToolDenialKind =
  | 'permission-rule'
  | 'user-rejected'
  | 'automode-blocked'
  | 'automode-unavailable'
  | 'cancelled'
  | 'interrupted'
  | (string & {});

/** Claude Code's `permissionDecision` on a refused call, as it writes it. */
export interface ClaudeCodePermissionDecision {
  readonly decision: 'reject';
  /** `config` (a mode, rule or classifier), `hook`, `user_reject`, … */
  readonly source: string;
  /** `mode`, `rule`, `subcommandResults`, `classifier`, `hook`, `other`. */
  readonly reasonType?: string;
  /** `mode:dontAsk`, `rule:userSettings`, `classifier:auto-mode`, `hook:PreToolUse`, … */
  readonly reasonCode?: string;
  /** The settings file of the rule that refused: `userSettings`, `projectSettings`, `cliArg`, … */
  readonly ruleSource?: string;
  /** The auto mode classifier's category: `destructive_or_unwanted_actions`, … */
  readonly classifierCategory?: string;
}

/** Claude Code refused a tool call for a cause other than a hook: a mode, a rule, the classifier or the user. */
export interface ClaudeCodeDenial extends Located {
  readonly kind: 'denial';
  readonly toolCallId: string;
  readonly tool: string;
  readonly denialKind: ClaudeCodeToolDenialKind;
  /** Absent when Claude Code wrote none, as for most `user-rejected` calls. */
  readonly decision?: ClaudeCodePermissionDecision;
  /** The result text the agent read. */
  readonly message: string;
}

/** The user stopped the agent (Esc): during a reply, or at a tool call it was running or asking to run. */
export interface ClaudeCodeInterrupt extends Located {
  readonly kind: 'interrupt';
  readonly during: 'response' | 'tool_use';
}

/** The user answered an AskUserQuestion dialog. */
export interface ClaudeCodeAnswer extends Located {
  readonly kind: 'answer';
  readonly toolCallId: string;
  /** In the dialog's question order; a question the user left unanswered is absent. */
  readonly answers: readonly {
    readonly question: string;
    /** The chosen labels, or the user's own words when they typed instead. */
    readonly answer: string;
    /** Free-text notes the user added to the selection. */
    readonly notes?: string;
  }[];
}

export type ClaudeCodeSignal =
  | ClaudeCodeInterrupt
  | ClaudeCodeHookRefusal
  | ClaudeCodeDenial
  | ClaudeCodeAnswer;

/** The two rows Claude Code writes when the user stops it (CLI 2.1.335 constants). */
const INTERRUPTS = new Map<string, ClaudeCodeInterrupt['during']>([
  ['[Request interrupted by user]', 'response'],
  ['[Request interrupted by user for tool use]', 'tool_use'],
]);

/**
 * The marks in a Claude Code trajectory, its subagents' included, that the
 * user or the harness steered the agent, in step order. A refusal is read
 * from the `toolDenialKind` and `permissionDecision` Claude Code writes beside
 * a result, an answer from the dialog's `toolUseResult`, and an interrupt from
 * the fixed row Claude Code writes when the user stops it.
 */
export function claudeCodeSignals(trajectory: Trajectory): ClaudeCodeSignal[] {
  const signals: ClaudeCodeSignal[] = [];
  for (const { trajectoryId, step } of walkSteps(trajectory)) {
    const during = interruptDuring(step);
    if (during) {
      signals.push({
        kind: 'interrupt',
        trajectoryId,
        stepId: step.step_id,
        during,
      });
    }
    if (step.source !== 'agent') continue;
    for (const result of step.observation?.results ?? []) {
      const signal = resultSignal(step, result);
      if (signal)
        signals.push({ ...signal, trajectoryId, stepId: step.step_id });
    }
  }
  return signals;
}

/**
 * Claude Code writes an interrupt as a user row with no origin; a typed
 * prompt that holds the same words has origin `human`.
 */
function interruptDuring(
  step: Step,
): ClaudeCodeInterrupt['during'] | undefined {
  if (step.source !== 'user' || typeof step.message !== 'string')
    return undefined;
  if (record(step.extra?.claude_code)?.origin !== undefined) return undefined;
  return INTERRUPTS.get(step.message);
}

type Unlocated<T> = T extends unknown ? Omit<T, keyof Located> : never;

function resultSignal(
  step: AgentStep,
  result: ObservationResult,
): Unlocated<ClaudeCodeSignal> | undefined {
  const claudeCode = record(result.extra?.claude_code);
  const decision = record(claudeCode?.permission_decision);
  const toolCallId = result.source_call_id ?? '';
  const tool =
    step.tool_calls?.find((call) => call.tool_call_id === toolCallId)
      ?.function_name ?? '';
  const denialKind = claudeCode?.tool_denial_kind;
  if (typeof denialKind !== 'string') {
    return tool === 'AskUserQuestion'
      ? answer(toolCallId, record(claudeCode?.tool_use_result))
      : undefined;
  }
  const text = textOf(result.content);
  const refusal = rejection(decision);
  if (refusal?.reasonType === 'hook') {
    const event = refusal.reasonCode?.replace(/^hook:/, '') ?? '';
    const prefix = `${event}:${tool} hook error: `;
    return {
      kind: 'hook_refusal',
      toolCallId,
      tool,
      event,
      reason: text.startsWith(prefix) ? text.slice(prefix.length) : text,
    };
  }
  return {
    kind: 'denial',
    toolCallId,
    tool,
    denialKind,
    ...(refusal ? { decision: refusal } : {}),
    message: text,
  };
}

/** An answered dialog's `toolUseResult` (`questions`, `answers` and `annotations`, each keyed by question text) as an answer. */
function answer(
  toolCallId: string,
  result: Record<string, unknown> | undefined,
): Unlocated<ClaudeCodeAnswer> | undefined {
  const answers = record(result?.answers);
  if (!answers) return undefined;
  const annotations = record(result?.annotations);
  const questions = Array.isArray(result?.questions) ? result.questions : [];
  return {
    kind: 'answer',
    toolCallId,
    answers: questions.flatMap((entry) => {
      const question = record(entry)?.question;
      if (typeof question !== 'string') return [];
      const chosen = answers[question];
      if (typeof chosen !== 'string') return [];
      const notes = record(annotations?.[question])?.notes;
      return [
        {
          question,
          answer: chosen,
          ...(typeof notes === 'string' ? { notes } : {}),
        },
      ];
    }),
  };
}

/** A `permissionDecision` that rejected, with only its string fields; undefined for any other. */
function rejection(
  decision: Record<string, unknown> | undefined,
): ClaudeCodePermissionDecision | undefined {
  if (decision?.decision !== 'reject' || typeof decision.source !== 'string') {
    return undefined;
  }
  const optional = (
    ['reasonType', 'reasonCode', 'ruleSource', 'classifierCategory'] as const
  ).flatMap((key) => {
    const value = decision[key];
    return typeof value === 'string' ? [[key, value] as const] : [];
  });
  return {
    decision: 'reject',
    source: decision.source,
    ...Object.fromEntries(optional),
  };
}

function textOf(content: ObservationResult['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
