import type { ObservationResult, Step, Trajectory } from '../atif.ts';
import type {
  CancelledToolCall,
  InterruptedToolCall,
  RefusedToolCall,
  UnrecognizedToolDenial,
} from '../facts.ts';
import { resultText, walkSteps, walkToolCalls } from '../steps.ts';

/** Where a fact is: the trajectory that holds its step (a subagent's own id for a subagent), and the step. */
interface Located {
  readonly trajectoryId: string;
  readonly stepId: number;
}

/** The user stopped the agent (Esc): during a reply, or at a tool call it was running or asking to run. */
export interface ClaudeCodeInterrupt extends Located {
  readonly during: 'response' | 'tool_use';
}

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

/** A hook refused the call. */
export interface ClaudeCodeHookDenial extends RefusedToolCall {
  readonly by: 'hook';
  /** The hook event that refused: `PreToolUse`, … */
  readonly event: string;
}

/** Auto mode refused the call. */
export interface ClaudeCodeAutoModeDenial extends RefusedToolCall {
  readonly by: 'auto-mode';
  /** `blocked`: the classifier judged the call and said no. `unavailable`: it gave no verdict. */
  readonly classifier: 'blocked' | 'unavailable';
  /** Absent when Claude Code wrote none. */
  readonly decision?: ClaudeCodePermissionDecision;
}

/** A permission rule, mode or safety check refused the call. */
export interface ClaudeCodePermissionDenial extends RefusedToolCall {
  readonly by: 'permission';
  /** What proves that the permission system refused; without it the refuser is `unrecorded`. */
  readonly decision: ClaudeCodePermissionDecision;
}

/** The user refused the call at the prompt. */
export interface ClaudeCodeUserDenial extends RefusedToolCall {
  readonly by: 'user';
  /** Absent when Claude Code wrote none, as for most calls the user refused. */
  readonly decision?: ClaudeCodePermissionDecision;
}

/**
 * The call was refused, and Claude Code did not record who refused it: the
 * result has neither a `permissionDecision` nor a hook's opening. The text can
 * read like a hook's or like the permission system's, which proves neither.
 */
export interface ClaudeCodeUnrecordedDenial extends RefusedToolCall {
  readonly by: 'unrecorded';
}

/**
 * A tool call whose result carries a `toolDenialKind`: the common `ToolDenial`,
 * and on a refusal what Claude Code records of it.
 */
export type ClaudeCodeToolDenial =
  | ClaudeCodeHookDenial
  | ClaudeCodeAutoModeDenial
  | ClaudeCodePermissionDenial
  | ClaudeCodeUserDenial
  | ClaudeCodeUnrecordedDenial
  | InterruptedToolCall
  | CancelledToolCall
  | UnrecognizedToolDenial;

/** The user's answer to one AskUserQuestion dialog. */
export interface ClaudeCodeAnswer extends Located {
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

/**
 * What the user typed, in one of three forms. `text` is the user's own words:
 * typed text without its pasted blocks, a command with its arguments, or the
 * bash command.
 */
export type ClaudeCodePrompt =
  | (Located & {
      readonly form: 'typed';
      readonly text: string;
      /** Each `<pasted_content>` block's text, in order. */
      readonly pasted: readonly string[];
    })
  | (Located & {
      readonly form: 'command';
      readonly text: string;
      /** The slash command, `/` included: `/clear`, `/wait-what`, … */
      readonly name: string;
      readonly args: string;
    })
  | (Located & {
      readonly form: 'bash';
      /** The `!` command the user ran. */
      readonly text: string;
    });

/** A skill the session loaded, located at the step that holds its body. */
export interface ClaudeCodeLoadedSkill extends Located {
  /** The `Skill` call's `skill` (`coding:remove-code`), or the command the user typed (`wait-what`). */
  readonly name: string;
  readonly skillFile: string;
  /** The `Skill` call that loaded it; absent when the user typed the command. */
  readonly toolCallId?: string;
}

/** The first line Claude Code writes before a skill's body (CLI 2.1.335). */
const SKILL_DIRECTORY = /^Base directory for this skill: (.+)$/;

/**
 * Each skill the session loaded, in the trajectory and its subagents, in step
 * order. Claude Code injects a skill's body as an `isMeta` row that opens
 * with the skill's directory: after the result of the `Skill` call that
 * loaded it, naming that call in `sourceToolUseID`, or after the user's
 * `/name` row.
 */
export function claudeCodeLoadedSkills(
  trajectory: Trajectory,
): ClaudeCodeLoadedSkill[] {
  const skills: ClaudeCodeLoadedSkill[] = [];
  const previous = new Map<string, Step>();
  const calls = new Map<string, Record<string, unknown>>();
  for (const { trajectoryId, step } of walkSteps(trajectory)) {
    const before = previous.get(trajectoryId);
    previous.set(trajectoryId, step);
    if (step.source === 'agent') {
      for (const call of step.tool_calls ?? []) {
        calls.set(call.tool_call_id, call.arguments);
      }
      continue;
    }
    const claudeCode = record(step.extra?.claude_code);
    if (claudeCode?.is_meta !== true || typeof step.message !== 'string') {
      continue;
    }
    const directory = SKILL_DIRECTORY.exec(
      step.message.split('\n', 1)[0] ?? '',
    )?.[1];
    if (directory === undefined) continue;
    const toolCallId = claudeCode.source_tool_use_id;
    const called =
      typeof toolCallId === 'string' ? calls.get(toolCallId)?.skill : undefined;
    const typed =
      before?.source === 'user' && typeof before.message === 'string'
        ? /<command-name>\/?([^<\s]+)<\/command-name>/.exec(before.message)?.[1]
        : undefined;
    skills.push({
      trajectoryId,
      stepId: step.step_id,
      name:
        typeof called === 'string'
          ? called
          : (typed ?? directory.split('/').at(-1) ?? directory),
      skillFile: `${directory}/SKILL.md`,
      ...(typeof toolCallId === 'string' ? { toolCallId } : {}),
    });
  }
  return skills;
}

/** The two rows Claude Code writes when the user stops it (CLI 2.1.335 constants). */
const INTERRUPTS = new Map<string, ClaudeCodeInterrupt['during']>([
  ['[Request interrupted by user]', 'response'],
  ['[Request interrupted by user for tool use]', 'tool_use'],
]);

/** A pasted block as Claude Code writes it; the closing tag repeats the id (CLI 2.1.335). */
const PASTED =
  /<pasted_content(?:\s[^>]*)?>([\s\S]*?)<\/pasted_content(?:\s[^>]*)?>/g;

/**
 * Each time the user stopped the agent, in the trajectory and its subagents,
 * in step order. Claude Code writes an interrupt as a user row with no origin
 * and one of two fixed texts; a typed prompt with the same words has origin
 * `human`, so it is none.
 */
export function claudeCodeInterrupts(
  trajectory: Trajectory,
): ClaudeCodeInterrupt[] {
  return [...walkSteps(trajectory)].flatMap(({ trajectoryId, step }) => {
    const during = interruptDuring(step);
    return during ? [{ trajectoryId, stepId: step.step_id, during }] : [];
  });
}

/**
 * Each tool call Claude Code marks denied, in the trajectory and its
 * subagents, in step order, read from the `toolDenialKind` and
 * `permissionDecision` the adapter keeps in a result's `extra.claude_code`.
 */
export function claudeCodeToolDenials(
  trajectory: Trajectory,
): ClaudeCodeToolDenial[] {
  return [...callResults(trajectory)].flatMap(
    (call): ClaudeCodeToolDenial[] => {
      const recorded = call.claudeCode?.tool_denial_kind;
      if (typeof recorded !== 'string') return [];
      const denied = {
        trajectoryId: call.trajectoryId,
        stepId: call.stepId,
        toolCallId: call.toolCallId,
        tool: call.tool,
        reason: resultText(call.result.content),
      };
      const decision = rejection(record(call.claudeCode?.permission_decision));
      const decided = decision ? { decision } : {};
      switch (recorded) {
        case 'permission-rule': {
          const hook = hookRefusal(denied.reason, decision);
          if (hook) {
            return [{ kind: 'refused', by: 'hook', ...denied, ...hook }];
          }
          return decision
            ? [{ kind: 'refused', by: 'permission', ...denied, decision }]
            : [{ kind: 'refused', by: 'unrecorded', ...denied }];
        }
        case 'automode-blocked':
        case 'automode-unavailable':
          return [
            {
              kind: 'refused',
              by: 'auto-mode',
              ...denied,
              classifier:
                recorded === 'automode-blocked' ? 'blocked' : 'unavailable',
              ...decided,
            },
          ];
        case 'user-rejected':
          return [{ kind: 'refused', by: 'user', ...denied, ...decided }];
        case 'interrupted':
        case 'cancelled':
          return [{ kind: recorded, ...denied }];
        default:
          return [{ kind: 'unrecognized', recorded, ...denied }];
      }
    },
  );
}

/**
 * The hook event and the hook's own words when the record proves that a hook
 * refused the call: by the opening `<event>:<tool> hook error: ` of the result
 * text, beside which older builds write no decision, or one without a
 * `reasonCode`; or by the decision alone. A result with neither is undefined,
 * though many of these read like a hook's refusal.
 */
function hookRefusal(
  text: string,
  decision: ClaudeCodePermissionDecision | undefined,
): { event: string; reason: string } | undefined {
  const opening = /^(\w+):\S+ hook error: /.exec(text);
  if (opening) {
    return { event: opening[1], reason: text.slice(opening[0].length) };
  }
  if (decision?.reasonType !== 'hook') return undefined;
  return {
    event: decision.reasonCode?.replace(/^hook:/, '') ?? '',
    reason: text,
  };
}

/**
 * Each AskUserQuestion dialog the user answered, in the trajectory and its
 * subagents, in step order, from the result's `toolUseResult` (`questions`,
 * `answers` and `annotations`, each keyed by question text). A refused dialog
 * is a tool denial, not an answer.
 */
export function claudeCodeAnswers(trajectory: Trajectory): ClaudeCodeAnswer[] {
  return [...callResults(trajectory)].flatMap((call): ClaudeCodeAnswer[] => {
    if (call.tool !== 'AskUserQuestion') return [];
    if (call.claudeCode?.tool_denial_kind !== undefined) return [];
    const result = record(call.claudeCode?.tool_use_result);
    const answers = record(result?.answers);
    if (!answers) return [];
    const annotations = record(result?.annotations);
    const questions = Array.isArray(result?.questions) ? result.questions : [];
    return [
      {
        trajectoryId: call.trajectoryId,
        stepId: call.stepId,
        toolCallId: call.toolCallId,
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
      },
    ];
  });
}

/**
 * Each thing the user typed, in the trajectory and its subagents, in step
 * order: a user step with origin `human` (a prompt typed mid-turn included),
 * and a slash command or `!` bash row, which Claude Code writes with no origin
 * for a built-in command. A row a plugin, a peer, a task notification or a
 * headless run sent is none.
 */
export function claudeCodePrompts(trajectory: Trajectory): ClaudeCodePrompt[] {
  return [...walkSteps(trajectory)].flatMap(
    ({ trajectoryId, step }): ClaudeCodePrompt[] => {
      if (step.source !== 'user' || typeof step.message !== 'string') return [];
      const origin = record(step.extra?.claude_code)?.origin;
      if (origin !== undefined && origin !== 'human') return [];
      const located = { trajectoryId, stepId: step.step_id };
      const message = step.message;
      const bash = /^\s*<bash-input>([\s\S]*?)<\/bash-input>/.exec(message);
      if (bash) return [{ form: 'bash', ...located, text: bash.at(1) ?? '' }];
      const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(message);
      if (name && /^\s*<command-(?:name|message)>/.test(message)) {
        const command = name.at(1) ?? '';
        const args =
          /<command-args>([\s\S]*?)<\/command-args>/.exec(message)?.[1] ?? '';
        return [
          {
            form: 'command',
            ...located,
            text: args === '' ? command : `${command} ${args}`,
            name: command,
            args,
          },
        ];
      }
      if (origin !== 'human') return [];
      const pasted: string[] = [];
      const text = message.replace(PASTED, (_block, content: string) => {
        pasted.push(content.trim());
        return '';
      });
      return [{ form: 'typed', ...located, text: text.trim(), pasted }];
    },
  );
}

function interruptDuring(
  step: Step,
): ClaudeCodeInterrupt['during'] | undefined {
  if (step.source !== 'user' || typeof step.message !== 'string') {
    return undefined;
  }
  if (record(step.extra?.claude_code)?.origin !== undefined) return undefined;
  return INTERRUPTS.get(step.message);
}

/** Each tool call that has its result, with the result's `extra.claude_code`. */
function* callResults(trajectory: Trajectory): Generator<{
  trajectoryId: string;
  stepId: number;
  toolCallId: string;
  tool: string;
  result: ObservationResult;
  claudeCode: Record<string, unknown> | undefined;
}> {
  for (const { trajectoryId, step, call, result } of walkToolCalls(
    trajectory,
  )) {
    if (result === undefined) continue;
    yield {
      trajectoryId,
      stepId: step.step_id,
      toolCallId: call.tool_call_id,
      tool: call.function_name,
      result,
      claudeCode: record(result.extra?.claude_code),
    };
  }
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

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
