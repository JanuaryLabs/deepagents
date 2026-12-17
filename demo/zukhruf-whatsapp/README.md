# demo-zukhruf-whatsapp

A WhatsApp-style group on self-hosted eve. The eve app in `agent/` has five
participants:

- researcher
- engineer
- product
- critic
- creative

There is no AI manager and no speaker selector. The TypeScript host,
`WhatsAppGroup`, behaves like the WhatsApp service:

1. A public message is delivered to every other group member.
2. Their turns run concurrently.
3. Each member decides whether its specialty provides something useful and
   non-duplicative.
4. A member remains publicly silent unless it explicitly calls
   `reply_to_group`.
5. Public replies are delivered to every other member as the next notification
   batch.
6. The conversation becomes quiet when a complete batch produces no replies.

Ordinary assistant text remains private to the member. This keeps “I saw it but
have nothing to add” out of the public conversation.

There is deliberately no maximum round or message count in this demo.

## How it maps to eve

- Each member of a group is one eve session at its own address of the
  `whatsapp` channel, `<group>/<member>`.
- `agent/instructions/participant.ts` gives each session the persona of the
  member its address names.
- The host posts a notification to the member's address, then reads the
  member's session stream through the eve client: the turn's completed
  `reply_to_group` calls are its public replies.

## Files

- `agent/agent.ts`: the model and the Postgres world.
- `agent/channels/whatsapp.ts`: the members' inboxes.
- `agent/channels/eve.ts`: eve's session routes, for the host's eve client.
- `agent/instructions/participant.ts`: the persona per address.
- `agent/tools/reply_to_group.ts`: the public reply.
- `agent/lib/`: the participants, the reply's input and the host's
  credentials.
- `world/index.ts`: the Postgres world on the app's pool.
- `whatsapp.ts`: the group host; `run.ts`: the five-member scenario.
- `scripted/agent/agent.ts`: the test's model, copied over `agent/agent.ts`.

## Run

Bootstrap a Postgres database for the world once:

```sh
WORKFLOW_POSTGRES_URL=postgres://… node node_modules/@workflow/world-postgres/bin/setup.js
```

Build and serve the app, then run the group from another terminal:

```sh
export DATABASE_URL=postgres://… WHATSAPP_PASSWORD=…
WORKFLOW_POSTGRES_DEPLOYMENT_ID=whatsapp-1 npm run eve:build --workspace @deepagents/demo-zukhruf-whatsapp
OPENAI_API_KEY=… WORKFLOW_POSTGRES_DEPLOYMENT_ID=whatsapp-1 npm run eve:start --workspace @deepagents/demo-zukhruf-whatsapp
npm start --workspace @deepagents/demo-zukhruf-whatsapp
```

The demo uses a local-first AI product question.

## Verify

```sh
nx run @deepagents/demo-zukhruf-whatsapp:test
nx run @deepagents/demo-zukhruf-whatsapp:typecheck
```
