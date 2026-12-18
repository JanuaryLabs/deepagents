# demo-zukhruf-simple

The smallest complete agent on self-hosted eve: one agent with a Docker
sandbox, a skill, image uploads, Socratic planning and a browser that runs the
tools websites expose through WebMCP.

## How it maps to eve

- Each chat's sandbox is a Docker container in the `zukhruf-simple`
  namespace, stopped after a minute idle. The images a person attaches are
  stored in that container under `/workspace/.uploads`, up to 20 MiB each.
- `explain-zukhruf` is an eve skill: the model sees its name and description
  and loads it with `eve__skill`.
- The instructions are context fragments rendered by `fragmentInstructions`:
  the assistant's role, the WebMCP guidance and the Socratic plan's
  instructions. The plan lives at `/workspace/.deepagents/plan.json` in the
  sandbox, written with eve's `write_file`.
- The browser is an eve MCP connection. Chrome DevTools MCP serves only stdio
  and eve connects only over HTTP, so `browser.ts` serves it on a Streamable
  HTTP URL with supergateway. Its tools reach the model as `browser__<tool>`:
  it finds them with `eve__search` and calls them with `eve__tool`.
- Compaction is eve's default for the model, behind the regenerate marks.

## Files

- `agent/agent.ts`: the model, the Postgres world and the regenerate
  compaction.
- `agent/lib/model.ts`: OpenAI `gpt-5.6-luna`.
- `agent/instructions/assistant.ts`: the agent's instructions.
- `agent/skills/explain-zukhruf/SKILL.md`: the skill.
- `agent/connections/browser.ts`: the browser connection, at
  `BROWSER_MCP_URL`.
- `agent/lib/environment.ts`, `agent/sandbox.ts`: the Docker environment and
  each session's sandbox in it.
- `agent/lib/mirror.ts`: the mirror (`SessionMirror`) and its operator client,
  shared by the channel and the leader.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process
  (`mirrorInstrumentation`).
- `agent/channels/deepagents.ts`: the chats and their uploads, on the session
  routes and wire format of `@deepagents/agent/http`.
- `agent/channels/eve.ts`: eve's session routes, for the mirror's client
  (`operatorChannel`).
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats and the regenerate marks.
- `browser.ts`: the browser service.
- `run.ts`: sends one message and prints the turn as it streams.
- `scripted/agent/lib/model.ts`: the test's model, copied over
  `agent/lib/model.ts`.

## Run

Docker runs the sandboxes. The browser needs Google Chrome 160 or newer, the
version chrome-devtools-mcp 1.17.0 is built for: Chromium 158 refuses its
WebMCP tool calls. Set `OPENAI_API_KEY`. Bootstrap a Postgres database once:

```sh
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-simple
```

Start the browser service. It opens its own visible Chrome window on the first
browser tool call, with WebMCP enabled and a temporary profile that every chat
shares; sign in to websites in that window when needed. It listens on
`BROWSER_PORT`, 8931 by default. After `--`, `--headless` runs Chrome without a
window and `--executablePath <path>` names the Chrome to launch:

```sh
npm run browser --workspace @deepagents/demo-zukhruf-simple
```

Build and serve the app; every `eve start` process runs the mirror's leader:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=simple-1
export SIMPLE_USER=me SIMPLE_PASSWORD=… OPERATOR_PASSWORD=…
export BROWSER_MCP_URL=http://127.0.0.1:8931/browser/mcp
npm run eve:build --workspace @deepagents/demo-zukhruf-simple
npm run eve:start --workspace @deepagents/demo-zukhruf-simple
```

Then, with the same environment, ask it to use a website's WebMCP tools:

```sh
node demo/zukhruf-simple/run.ts "Open https://googlechromelabs.github.io/webmcp-tools/demos/explainer/ and use its WebMCP tools to find available appointments on September 15, 2026. Do not book one."
```

Websites must expose WebMCP tools for this to work; the demo adds no tools to
other websites.

## Verify

The test needs no model API key. It runs the browser service headless, so it
needs Chrome stable where chrome-devtools-mcp looks for it, or `CHROME_PATH`
naming another Chrome or Chromium 160 or newer:

```sh
nx run @deepagents/demo-zukhruf-simple:test
nx run @deepagents/demo-zukhruf-simple:typecheck
```
