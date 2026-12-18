import { Command, ExitError } from '@zukhruf/process';
import { waitFor } from '@zukhruf/testing/async';
import { type UIMessage, getToolName, isTextUIPart, isToolUIPart } from 'ai';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { z } from 'zod';

import { buildEveApp, worldDatabase } from '@deepagents/eve-testing';

const person = { username: 'ada', password: 'simple-test' };
const authorization = `Basic ${Buffer.from(`${person.username}:${person.password}`).toString('base64')}`;

/** A node script of the demo, as its README runs it. */
function script(file: string, env: NodeJS.ProcessEnv, args: string[] = []) {
  return new Command(
    process.execPath,
    [join(import.meta.dirname, file), ...args],
    { env, clock: globalThis, name: file },
  );
}

/** A page that registers one WebMCP tool, `greet`, which writes and returns its greeting. */
async function site() {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html>
      <title>WebMCP integration</title>
      <output id="greeting"></output>
      <script type="module">
        await document.modelContext.registerTool({
          name: 'greet',
          description: 'Greet someone and display their greeting on the page.',
          inputSchema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
          },
          execute: ({ name }) => {
            document.querySelector('#greeting').textContent = 'Hello, ' + name + '!';
            return document.querySelector('#greeting').textContent;
          },
        });
      </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return Object.assign(server, { url: `http://127.0.0.1:${address.port}/` });
}

const announced = /Browser MCP: (?<url>\S+)/;

/**
 * `browser.ts` as the README runs it, headless, on a port the system picks.
 * `CHROME_PATH` names the Chrome it launches when Chrome stable is not where
 * chrome-devtools-mcp looks for it.
 */
async function browser(signal: AbortSignal) {
  const chrome = process.env.CHROME_PATH;
  const started = await script(
    'browser.ts',
    { ...process.env, BROWSER_PORT: '0' },
    [
      '--headless',
      ...(chrome === undefined ? [] : [`--executablePath=${chrome}`]),
    ],
  ).start({ ready: { line: announced }, signal });
  for await (const line of started.lines()) {
    const url = announced.exec(line)?.groups?.url;
    if (url !== undefined) return Object.assign(started, { url });
  }
  throw new Error('browser.ts ended its stdout before it announced its URL');
}

/** The demo as its README runs it: the tables set up, the browser service, and the app served by `eve start` with the scripted model. */
async function served(signal: AbortSignal) {
  const resources = new AsyncDisposableStack();
  try {
    const database = resources.use(await worldDatabase(signal));
    const { url } = resources.use(await browser(signal));
    const env = {
      ...process.env,
      DATABASE_URL: database.connectionString,
      WORKFLOW_POSTGRES_DEPLOYMENT_ID: 'simple-test-1',
      SIMPLE_USER: person.username,
      SIMPLE_PASSWORD: person.password,
      OPERATOR_PASSWORD: 'operator-test',
      BROWSER_MCP_URL: url,
    };
    const setup = await script('setup.ts', env).run({ signal });
    if (setup.exitCode !== 0) throw new ExitError('setup.ts', setup);
    const app = resources.use(
      await buildEveApp(
        {
          root: import.meta.dirname,
          overlays: [join(import.meta.dirname, 'scripted')],
        },
        { env, skipSandboxPrewarm: false, signal },
      ),
    );
    const { origin } = resources.use(await app.serve(env, signal));
    const moved = resources.move();
    return {
      origin,
      [Symbol.asyncDispose]: () => moved.disposeAsync(),
    };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}

const chatSchema = z.looseObject({ messages: z.array(z.custom<UIMessage>()) });

/** Each message of the chat as `[role, its tools in call order, text]`, as `GET /session/:chatId` reads it to the person. */
async function chat(origin: string, chatId: string) {
  const response = await fetch(`${origin}/session/${chatId}`, {
    headers: { authorization },
  });
  assert.equal(response.status, 200, await response.clone().text());
  return chatSchema.parse(await response.json()).messages.map((message) => [
    message.role,
    message.parts.filter(isToolUIPart).map(getToolName),
    message.parts
      .filter(isTextUIPart)
      .map((part) => part.text)
      .join(''),
  ]);
}

async function send(origin: string, chatId: string, message: string) {
  const response = await fetch(`${origin}/session/${chatId}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({
      sessionId: chatId,
      message: {
        id: crypto.randomUUID(),
        role: 'user',
        parts: [{ type: 'text', text: message }],
      },
      trigger: 'submit-message',
    }),
  });
  assert.equal(response.status, 202, await response.clone().text());
}

test(
  "the agent opens a site through the browser connection, discovers its WebMCP tools and runs one, and answers with the site's result",
  { timeout: 600_000 },
  async (t) => {
    await using page = await site();
    await using app = await served(t.signal);
    const chatId = crypto.randomUUID();
    const request = `Open ${page.url}, discover its WebMCP tools, and greet WebMCP.`;

    await send(app.origin, chatId, request);

    await waitFor(
      async () => {
        assert.deepEqual(await chat(app.origin, chatId), [
          ['user', [], request],
          [
            'assistant',
            [
              'browser__new_page',
              'browser__list_webmcp_tools',
              'browser__execute_webmcp_tool',
            ],
            'Hello, WebMCP!',
          ],
        ]);
      },
      { signal: t.signal, interval: 500 },
    );
  },
);
