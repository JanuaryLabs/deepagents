import { reminder, role } from '@deepagents/context';
import { fragmentInstructions } from '@deepagents/eve/instructions';

export default fragmentInstructions(() => [
  role('You are a concise assistant.'),
  reminder('Keep answers short.'),
]);
