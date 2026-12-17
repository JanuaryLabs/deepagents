# demo-zukhruf-schedules

An agent on self-hosted eve that schedules a person's tasks. Ask it in a chat
to do something later; when the task falls due, the schedule starts a new chat
for you with the task and the agent's answer, listed in your `/history`.

## How it maps to eve

- `agent/schedules/tasks.ts` is an eve dynamic schedule collection on
  `postgresScheduleProvider` of `@deepagents/eve/schedules`. The model manages
  it through eve's tools, `schedule__tasks__create` and the others, with no
  approval: each schedule belongs to its creator, and a scheduled chat has no
  one present to approve.
- Each occurrence sends `Scheduled task: <task>` to the deepagents channel,
  whose `receive` starts a new chat for the schedule's creator. No occurrence
  continues an existing chat.
- A process fires occurrences only after it has served a schedule operation
  (create, list, …) since it started. After a full restart, occurrences wait
  for the next operation.
- The agent runs JavaScript with `js-exec` in eve's just-bash sandbox.

## Files

- `agent/agent.ts`: the Postgres world and the regenerate compaction.
- `agent/instructions.md`: the agent's instructions.
- `agent/lib/model.ts`: Codex `gpt-5.5` on your ChatGPT login.
- `agent/sandbox.ts`: just-bash with `js-exec`.
- `agent/schedules/tasks.ts`: the person's tasks.
- `agent/lib/mirror.ts`: the mirror (`SessionMirror`) and its operator client,
  shared by the channel and the leader.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process
  (`mirrorInstrumentation`), which writes the chats and `/history` from eve's
  session streams.
- `agent/channels/deepagents.ts`: the chats, on the session routes and wire
  format of `@deepagents/agent/http`.
- `agent/channels/eve.ts`: eve's session routes, for the mirror's client
  (`operatorChannel`).
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats, the regenerate marks and the
  schedules.
- `scripted/agent/lib/model.ts`: the test's model, copied over
  `agent/lib/model.ts`.

## Run

Run `codex login` first if needed; no OpenAI API key is required.

Bootstrap a Postgres database once:

```sh
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-schedules
```

Build and serve the app; every `eve start` process runs the mirror's leader:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=schedules-1
export SCHEDULES_USER=me SCHEDULES_PASSWORD=… OPERATOR_PASSWORD=…
npm run eve:build --workspace @deepagents/demo-zukhruf-schedules
npm run eve:start --workspace @deepagents/demo-zukhruf-schedules
```

Ask for a task in a new chat, then read your history:

```sh
chat=$(uuidgen)
curl -u "$SCHEDULES_USER:$SCHEDULES_PASSWORD" -H 'content-type: application/json' \
  "http://127.0.0.1:3000/session/$chat" -d "{
    \"sessionId\": \"$chat\", \"trigger\": \"submit-message\",
    \"message\": { \"id\": \"$(uuidgen)\", \"role\": \"user\",
      \"parts\": [{ \"type\": \"text\", \"text\": \"In two minutes, summarize what js-exec can do.\" }] } }"
curl -u "$SCHEDULES_USER:$SCHEDULES_PASSWORD" http://127.0.0.1:3000/history
```

Managing the schedules from the browser DevTool waits for the DevTool's move
to eve (#8799 step 8).

## Verify

```sh
nx run @deepagents/demo-zukhruf-schedules:test
nx run @deepagents/demo-zukhruf-schedules:typecheck
```
