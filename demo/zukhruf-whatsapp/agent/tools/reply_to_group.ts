import { defineTool } from 'eve/tools';

import { replyToGroupInput } from '../lib/reply-to-group.ts';

export default defineTool({
  description: 'Post one useful contribution to the public group chat.',
  inputSchema: replyToGroupInput,
  execute: () => ({ posted: true }),
});
