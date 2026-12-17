import type {
  AgentStep,
  ObservationResult,
  Step,
  ToolCall,
  Trajectory,
} from './atif.ts';

/** Every step of a trajectory and of its embedded subagents, with the id of the trajectory that holds it. */
export function* walkSteps(
  trajectory: Trajectory,
): Generator<{ trajectoryId: string; step: Step }> {
  const trajectoryId = trajectory.trajectory_id ?? trajectory.session_id;
  if (trajectoryId == null) {
    throw new TypeError(
      'the trajectory has neither a trajectory_id nor a session_id',
    );
  }
  for (const step of trajectory.steps) yield { trajectoryId, step };
  for (const subagent of trajectory.subagent_trajectories ?? []) {
    yield* walkSteps(subagent);
  }
}

/**
 * Each tool call of an agent step, in call order, with the observation result
 * that names it in `source_call_id` (ATIF lets a result name only a call of
 * its own step). A result with no content holds no output: Codex writes one
 * only to link the subagent a call spawned, so its call has no result.
 */
export function* stepToolCalls(
  step: AgentStep,
): Generator<{ call: ToolCall; result: ObservationResult | undefined }> {
  for (const call of step.tool_calls ?? []) {
    const result = step.observation?.results.find(
      (candidate) =>
        candidate.source_call_id === call.tool_call_id &&
        candidate.content != null,
    );
    yield { call, result };
  }
}

/** Each tool call of a trajectory and of its embedded subagents, in step order, with its result. */
export function* walkToolCalls(trajectory: Trajectory): Generator<{
  trajectoryId: string;
  step: AgentStep;
  call: ToolCall;
  result: ObservationResult | undefined;
}> {
  for (const { trajectoryId, step } of walkSteps(trajectory)) {
    if (step.source !== 'agent') continue;
    for (const { call, result } of stepToolCalls(step)) {
      yield { trajectoryId, step, call, result };
    }
  }
}

/** A result's text: the string itself, or its text parts joined by newlines. */
export function resultText(content: ObservationResult['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
}
