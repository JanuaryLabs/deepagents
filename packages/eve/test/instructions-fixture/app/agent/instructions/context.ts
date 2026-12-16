import { fragment, role } from '@deepagents/context';
import { fragmentInstructions } from '@deepagents/eve/instructions';

export default fragmentInstructions((ctx) => [
  role('You are a concise assistant.'),
  fragment('session', ctx.session.id),
]);
