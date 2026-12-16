import { defineTool } from 'eve/tools';
import { z } from 'zod';

import { notesState } from '../lib/notes-state.ts';

export default defineTool({
  description: "Report the session's id, state and notes.txt.",
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    const sandbox = await ctx.getSandbox();
    const notes = await sandbox.run({ command: 'cat notes.txt' });
    return {
      session: ctx.session.id,
      state: notesState.get(),
      notes: notes.stdout.trim(),
    };
  },
});
