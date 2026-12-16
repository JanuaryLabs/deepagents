import { defineTool } from 'eve/tools';
import { once } from 'eve/tools/approval';
import { z } from 'zod';

import { notesState } from '../lib/notes-state.ts';

export default defineTool({
  description:
    'Append a note to notes.txt in the sandbox and count it in the session state; a person approves it once per session.',
  inputSchema: z.object({ text: z.string() }),
  approval: once(),
  async execute({ text }, ctx) {
    const sandbox = await ctx.getSandbox();
    await sandbox.run({ command: `echo ${JSON.stringify(text)} >> notes.txt` });
    notesState.update((notes) => ({ writes: notes.writes + 1, last: text }));
    return { wrote: text };
  },
});
