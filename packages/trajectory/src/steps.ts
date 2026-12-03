import type { Step, Trajectory } from './atif.ts';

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
