import { defineTool } from 'eve/tools';
import { z } from 'zod';

export default defineTool({
  description: 'Look something up.',
  inputSchema: z.object({ query: z.string() }),
  async execute({ query }) {
    return { found: query };
  },
});
