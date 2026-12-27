import { role } from '@deepagents/context';
import { fragmentInstructions } from '@deepagents/eve/instructions';

/** In place of the team fixture's `teamInstructions`: no model call uses the mailbox. */
export default fragmentInstructions(() => [role('You are the root agent.')]);
