import { defineTool } from 'eve/tools';
import { z } from 'zod';

export default defineTool({
  description: 'Answers pong.',
  inputSchema: z.object({}),
  execute: () => 'pong',
});
