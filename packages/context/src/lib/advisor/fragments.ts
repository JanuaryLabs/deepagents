import type { ContextFragment } from '../fragments.ts';
import { hint, workflow } from '../fragments/domain.ts';

export function advisorTiming(): ContextFragment {
  return workflow({
    task: 'Advisor consultation protocol',
    triggers: ['advisor', 'consult', 'guidance', 'stuck', 'uncertain'],
    steps: [
      'Call the advisor tool BEFORE beginning substantive work — after initial orientation (reading files, checking state) but before writing, editing, or committing to an approach.',
      'Call the advisor tool when STUCK — errors recurring, approach not converging, or results that do not fit expectations.',
      'Call the advisor tool BEFORE declaring a task complete — make your deliverable durable first (write the file, save the result), then consult.',
      'Do NOT call the advisor for simple, routine tasks where the next action is obvious from tool output you just read.',
      'Do NOT call the advisor repeatedly for the same question — incorporate guidance and proceed.',
    ],
    notes:
      'The advisor sees the full conversation. Give the advice serious weight. If you follow a step and it fails empirically, or you have primary-source evidence that contradicts a specific claim, adapt — but surface the conflict in another advisor call rather than silently switching.',
  });
}

export function advisorConciseness(): ContextFragment {
  return hint(
    'When interpreting advisor guidance, focus on actionable directives. The advisor provides strategic direction, not implementation details. Apply the guidance immediately rather than restating it.',
  );
}

export function advisorStrategy(): ContextFragment[] {
  return [advisorTiming(), advisorConciseness()];
}
