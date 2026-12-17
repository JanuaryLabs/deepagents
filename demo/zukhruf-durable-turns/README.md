# demo-zukhruf-durable-turns

**Durable independent agents** on self-hosted eve: the root and a specialist
each run in their own session, history, mailbox and sandbox, and a client can
drop the root's stream and pick it up again.

```text
/root (DurableTurnsAgent)
  └─ fifo (specialist)
```

The root calls `spawn_agent`, which returns at once, then `wait_agent` in the
same turn. The specialist's settled turn puts its answer in the root's mailbox
as a `FINAL_ANSWER`; mail never wakes an idle agent, which is why the root
waits.

`run.ts` shows it from the outside: it sends a message to a new chat, reads
the root's session stream until the root waits, detaches, re-attaches from
line 0 and reads to the end of the turn, and prints every status change of the
root and the specialist from the mirror's status feed.

## How it maps to eve

- The root and the specialist are team profiles of `@deepagents/eve/team` in
  one eve agent, each with its own model, instructions, tools and sandbox.
- The root's sandbox is a Docker container per session; the specialist's is a
  Docker container in its own namespace, so it never sees the root's files.
- The specialist's `explain-fifo` skill is a profile skill: eve 1.16.0 gives
  every profile the agent's skill files, so a skill only one profile has
  lives on that profile.
- The person's chats are on the deepagents channel; `run.ts` re-attaches with
  eve's client and reads the status feed with `SessionMirror.subscribe`.

## Files

- `agent/agent.ts`: the profile's model, the Postgres world and the regenerate
  compaction.
- `agent/lib/root.ts`, `agent/lib/specialist.ts`: each agent type's
  instructions, tools, skills and sandbox.
- `agent/lib/models.ts`: each agent type's model.
- `agent/lib/team.ts`: the profiles, the team channel and tools, the mirror
  and the mailboxes.
- `agent/instructions/`, `agent/tools/`, `agent/skills/`: the profile's
  instructions, tools and skills, the mail drain and the team tools.
- `agent/sandbox.ts`: each profile's sessions in its own environment.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process
  (`mirrorInstrumentation`).
- `agent/channels/deepagents.ts`: the chats, on the session routes and wire
  format of `@deepagents/agent/http`.
- `agent/channels/eve.ts`: eve's session routes, for the mirror's client
  (`operatorChannel`).
- `agent/channels/team.ts`: the channel each child's chat lives on.
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats, the mailboxes and the
  regenerate marks.
- `run.ts`: the detach, re-attach and status walkthrough.
- `scripted/agent/lib/models.ts`: the test's models, copied over
  `agent/lib/models.ts`.

## Run

Docker runs the sandboxes. Set `OPENAI_API_KEY`. Bootstrap a Postgres
database once:

```sh
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-durable-turns
```

Build and serve the app; every `eve start` process runs the mirror's leader:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=durable-1
export DURABLE_USER=me DURABLE_PASSWORD=… OPERATOR_PASSWORD=…
npm run eve:build --workspace @deepagents/demo-zukhruf-durable-turns
npm run eve:start --workspace @deepagents/demo-zukhruf-durable-turns
```

Then, with the same environment:

```sh
node demo/zukhruf-durable-turns/run.ts "Use the specialist to explain strict FIFO queues with an example."
```

## Verify

```sh
nx run @deepagents/demo-zukhruf-durable-turns:test
nx run @deepagents/demo-zukhruf-durable-turns:typecheck
```
