# demo-zukhruf-research-bot

An asynchronous **multi-agent research bot** on self-hosted eve. It uses
independent conversations and durable mailboxes instead of blocking subagent
calls.

```text
/root
  └─ plan (planner)
       ├─ source-1 (researcher)
       ├─ source-2 (researcher)
       └─ source-3 (researcher)
```

The root calls `spawn_agent` and immediately returns control to the person.
Its planner runs in a separate chat, chooses three complementary research
angles, and spawns three independent researcher chats. Each researcher uses
the model vendor's hosted `web_search`, then calls `send_message` with the
canonical target `/root`. Each settled child turn also puts its final answer
in its parent's mailbox as a `FINAL_ANSWER`. Nothing waits for a child agent:
the mail reaches the root at the start of the person's next turn.

## How it maps to eve

- The root, the planner and the researcher are team profiles of
  `@deepagents/eve/team` in one eve agent: each session runs with its type's
  model, instructions and tools, and spawns only its own subagents. The root
  may spawn a planner, a planner its researchers.
- The researcher's `web_search` is eve's `webSearch({ provider: 'native' })`,
  OpenAI's hosted search for `openai.responses('gpt-4.1')`; the other agents
  have none.
- `teamInstructions` hands each agent its queued mail at the start of its next
  turn; an idle agent is never woken.
- The person's chats are on the deepagents channel, and `GET /history` lists
  each chat's subagents with their state.
- No agent runs a command, so every session shares eve's in-memory just-bash.

## Files

- `agent/agent.ts`: the profile's model, the Postgres world and the regenerate
  compaction.
- `agent/lib/root.ts`, `agent/lib/planner.ts`, `agent/lib/researcher.ts`: each
  agent type's instructions, tools and subagents.
- `agent/lib/models.ts`: each agent type's model.
- `agent/lib/team.ts`: the profiles, the team channel and tools, the mirror
  and the mailboxes.
- `agent/instructions/`, `agent/tools/`: the profile's instructions and tools,
  the mail drain and the team tools.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process
  (`mirrorInstrumentation`), which writes the chats, `/history` and each
  child's final answer from eve's session streams.
- `agent/channels/deepagents.ts`: the chats, on the session routes and wire
  format of `@deepagents/agent/http`.
- `agent/channels/eve.ts`: eve's session routes, for the mirror's client
  (`operatorChannel`).
- `agent/channels/team.ts`: the channel each child's chat lives on.
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats, the mailboxes and the
  regenerate marks.
- `scripted/agent/lib/models.ts`: the test's models, copied over
  `agent/lib/models.ts`.

## Run

Set `OPENAI_API_KEY`. Bootstrap a Postgres database once:

```sh
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-research-bot
```

Build and serve the app; every `eve start` process runs the mirror's leader:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=research-1
export RESEARCH_USER=me RESEARCH_PASSWORD=… OPERATOR_PASSWORD=…
npm run eve:build --workspace @deepagents/demo-zukhruf-research-bot
npm run eve:start --workspace @deepagents/demo-zukhruf-research-bot
```

Ask a research question in a new chat, watch its subagents in your history,
and ask for the report once they have completed:

```sh
chat=$(uuidgen)
curl -u "$RESEARCH_USER:$RESEARCH_PASSWORD" -H 'content-type: application/json' \
  "http://127.0.0.1:3000/session/$chat" -d "{
    \"sessionId\": \"$chat\", \"trigger\": \"submit-message\",
    \"message\": { \"id\": \"$(uuidgen)\", \"role\": \"user\",
      \"parts\": [{ \"type\": \"text\", \"text\": \"How do grid-scale batteries compare with pumped hydro?\" }] } }"
curl -u "$RESEARCH_USER:$RESEARCH_PASSWORD" http://127.0.0.1:3000/history
```

Inspecting the chats and their traces in the browser DevTool waits for the
DevTool's move to eve (#8799 step 8).

## Verify

```sh
nx run @deepagents/demo-zukhruf-research-bot:test
nx run @deepagents/demo-zukhruf-research-bot:typecheck
```
