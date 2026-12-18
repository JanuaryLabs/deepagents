# demo-zukhruf-group-chat

Microsoft's
[group chat orchestration pattern](https://learn.microsoft.com/en-us/azure/architecture/ai-ml/guide/ai-agent-design-patterns#group-chat-orchestration)
on self-hosted eve: a chat manager moderates one accumulating public
discussion of a proposal, and three participants speak for the community, the
environment and the budget.

```text
/root (group-chat-manager)
  ├─ community
  ├─ environment
  └─ budget
```

The shared thread is the manager's transcript:

- The manager keeps it at `/workspace/transcript.md` in its own sandbox and is
  its only writer.
- It chooses one next speaker at a time and sends the full current transcript
  in the `spawn_agent` or `followup_task` message, so a later participant
  answers the earlier ones' public contributions.
- Participants have no tools: the task is all they see, and they cannot
  change the discussion except by speaking.
- `wait_agent` holds the manager's turn until the participant's
  `FINAL_ANSWER` reaches its mailbox; the manager appends it to the
  transcript.
- The manager stops at consensus or after six contributions and answers with
  the consensus and the ordered speaker list.

`run.ts` sends the proposal to a new chat, prints the manager's turn to its
end, and prints every status change of the manager and its participants from
the mirror's status feed.

## How it maps to eve

- The manager and the participants are team profiles of
  `@deepagents/eve/team` in one eve agent. The three participants come from
  one `participant(name, expertise)` function.
- The manager has `read_file` and `write_file` in a Docker container with no
  network. A participant names no sandbox, so its session gets a container in
  the manager's environment, which eve starts with the session and nothing
  runs in.
- The person's chats are on the deepagents channel; `run.ts` reads the
  manager's session with eve's client and the status feed with
  `SessionMirror.subscribe`.

## Files

- `agent/agent.ts`: the profile's model, the Postgres world and the regenerate
  compaction.
- `agent/lib/manager.ts`, `agent/lib/participant.ts`: each agent type's
  instructions, tools and sandbox.
- `agent/lib/models.ts`: each agent type's model.
- `agent/lib/team.ts`: the profiles, the team channel and tools, the mirror
  and the mailboxes.
- `agent/instructions/`, `agent/tools/`: the profile's instructions and tools,
  the mail drain and the team tools.
- `agent/sandbox.ts`: each profile's sessions in its environment.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process
  (`mirrorInstrumentation`).
- `agent/channels/deepagents.ts`: the chats, on the session routes and wire
  format of `@deepagents/agent/http`.
- `agent/channels/eve.ts`: eve's session routes, for the mirror's client
  (`operatorChannel`).
- `agent/channels/team.ts`: the channel each participant's chat lives on.
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats, the mailboxes and the
  regenerate marks.
- `run.ts`: the park-proposal walkthrough.
- `scripted/agent/lib/models.ts`: the test's models, copied over
  `agent/lib/models.ts`.

## Run

Docker runs the sandboxes. Set `OPENAI_API_KEY`. Bootstrap a Postgres
database once:

```sh
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-group-chat
```

Build and serve the app; every `eve start` process runs the mirror's leader:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=group-chat-1
export GROUP_CHAT_USER=me GROUP_CHAT_PASSWORD=… OPERATOR_PASSWORD=…
npm run eve:build --workspace @deepagents/demo-zukhruf-group-chat
npm run eve:start --workspace @deepagents/demo-zukhruf-group-chat
```

Then, with the same environment, run the park proposal or pass your own:

```sh
node demo/zukhruf-group-chat/run.ts
```

## Verify

```sh
nx run @deepagents/demo-zukhruf-group-chat:test
nx run @deepagents/demo-zukhruf-group-chat:typecheck
```
