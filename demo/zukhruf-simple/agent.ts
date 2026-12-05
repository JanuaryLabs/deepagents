import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import { openai } from '@ai-sdk/openai';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineAgent } from '@deepagents/agent';
import { mcp } from '@deepagents/agent/mcp';
import { uploads } from '@deepagents/agent/uploads';
import {
  cacheLikelyCold,
  messagesExceed,
  tokensExceed,
} from '@deepagents/compaction';
import { fileTelemetry } from '@deepagents/devtool/traces';

import instructions from './instructions.ts';
import sandbox from './sandbox.ts';

export const traceTelemetry = fileTelemetry({
  path: join(import.meta.dirname, 'telemetry.jsonl'),
});
export const imageUploads = uploads({ directory: '/workspace/.uploads' });

const browser = mcp({
  name: 'browser',
  connect: () =>
    createMCPClient({
      transport: new StdioMCPTransport({
        command: process.execPath,
        args: [
          fileURLToPath(
            import.meta
              .resolve('chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js'),
          ),
          '--categoryExperimentalWebmcp=true',
          '--chrome-arg=--enable-features=WebMCP',
          '--isolated',
          ...(process.env.CI ? ['--headless'] : []),
          '--no-usage-statistics',
          '--no-performance-crux',
        ],
      }),
      initializationOptions: { timeout: 15_000 },
    }),
});

export default defineAgent({
  name: 'SimpleAgent',
  model: openai('gpt-5.6-luna'),
  compaction: {
    model: openai('gpt-5.6-terra'),
    triggers: [tokensExceed(24_000), messagesExceed(40), cacheLikelyCold()],
    targetTokens: 16_000,
    keepLastMessages: 4,
  },
  sandbox,
  instructions,
  plugins: [imageUploads, traceTelemetry, browser],
});
