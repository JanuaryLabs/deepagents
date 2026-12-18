import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Prompt,
} from '@ai-sdk/provider';
import { defineDynamic } from 'eve/models';

import {
  scriptedModel,
  text,
  toolCall,
  turnInput,
} from '@deepagents/eve-testing/model';

/**
 * The test's model, copied over `agent/lib/model.ts` before `eve build`.
 * Asked to greet on a site, it opens the site's URL with the browser
 * connection, lists the page's WebMCP tools, runs `greet` and answers with
 * the greeting the page returned.
 */

/** Each tool result of this conversation, as JSON, in order. */
function results(prompt: LanguageModelV4Prompt): string[] {
  return prompt.flatMap((message) =>
    message.role === 'tool'
      ? message.content.map((part) => JSON.stringify(part))
      : [],
  );
}

function browser(name: string, input: Record<string, unknown>) {
  return toolCall('eve__tool', { name: `browser__${name}`, input });
}

function answer({ prompt }: LanguageModelV4CallOptions) {
  const url = /https?:\/\/[^\s,]+/.exec(turnInput(prompt))?.[0];
  if (url === undefined) {
    throw new Error(`The scripted model has no URL in: ${turnInput(prompt)}`);
  }
  const [opened, discovered, executed] = results(prompt);
  if (opened === undefined) return browser('new_page', { url });
  const pageId = /(\d+): WebMCP integration/.exec(opened)?.[1];
  if (pageId === undefined) {
    throw new Error(`Opening the page returned no page id: ${opened}`);
  }
  if (discovered === undefined) {
    return browser('list_webmcp_tools', { pageId: Number(pageId) });
  }
  if (executed === undefined) {
    if (!discovered.includes('greet')) {
      throw new Error(`The page listed no greet tool: ${discovered}`);
    }
    return browser('execute_webmcp_tool', {
      pageId: Number(pageId),
      toolName: 'greet',
      input: JSON.stringify({ name: 'WebMCP' }),
    });
  }
  const greeting = /Hello, WebMCP!/.exec(executed)?.[0];
  if (greeting === undefined) {
    throw new Error(`The greet tool returned no greeting: ${executed}`);
  }
  return text(greeting);
}

const scripted = scriptedModel({ answer });

export const model = defineDynamic(() => ({
  model: scripted,
  modelContextWindowTokens: 64_000,
}));
