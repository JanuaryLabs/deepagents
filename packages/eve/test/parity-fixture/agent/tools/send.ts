import { defineTool } from 'eve/tools';
import { always } from 'eve/tools/approval';
import { z } from 'zod';

export default defineTool({
  description: 'Send something; a person approves every call.',
  inputSchema: z.object({ to: z.string() }),
  approval: always(),
  async execute({ to }) {
    return { sent: to };
  },
});
