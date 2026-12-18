# Self-Extending Agent Tree

A **self-extending agent tree** on self-hosted eve: orchestration, skill
authorship and task execution live in three fixed areas of responsibility.

```text
User message
    |
    v
+---------------------------+
| Root Agent                |
| decompose + resolve skills|
+-------------+-------------+
              |
       required skills?
          /          \
     all listed      one is missing
        |                  |
        |                  v
        |       +-------------------------+
        |       | Skill Authority Agent   |
        |       | create + validate skill |
        |       | publish skills/<name>/  |
        |       +------------+------------+
        |                    |
        +<-------------------+
        |
        | spawn fresh child: "Use <skill-name>"
        v
+---------------------------+
| General Task Agent        |
| load the named skills     |
| execute the user task     |
+-------------+-------------+
              |
              v
        Root -> User
```

The shared catalog folder is the handoff. Every session, the root's and each
child's, runs in its own Docker container, and every container mounts the
same `skills/` and `workspace/` volumes. eve rereads `skills/*/SKILL.md`
before every model call, so a skill the Skill Authority publishes is listed
on the root's next model call and on a new child's first one. General Task
receives skill names in its delegation message and loads each with
`eve__skill`. There is no manifest and no skill content in messages.

## How it maps to eve

- Root, Skill Authority and General Task are team profiles of
  `@deepagents/eve/team` in one eve agent. The root has no tools of its own:
  it spawns, waits and answers.
- `agent/skills/catalog.ts` is a dynamic skill: it lists the session
  sandbox's `skills/` and serves each `SKILL.md` as an eve skill.
- The root's Docker environment is every profile's; the other profiles name
  no sandbox.

## Files

- `agent/agent.ts`: the profile's model, the Postgres world and the
  regenerate compaction.
- `agent/lib/root.ts`, `agent/lib/skill-authority.ts`,
  `agent/lib/general-task.ts`: each agent type's instructions and tools; the
  root's holds the Docker environment and its volumes.
- `agent/lib/models.ts`: each agent type's model.
- `agent/lib/team.ts`: the profiles, the team channel and tools, the mirror
  and the mailboxes.
- `agent/skills/catalog.ts`: the shared catalog.
- `agent/instructions/`, `agent/tools/`: the profile's instructions and
  tools, the mail drain and the team tools.
- `agent/sandbox.ts`: each session in its own container.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process.
- `agent/channels/`: the chats (`deepagents.ts`), eve's session routes for the
  mirror's client (`eve.ts`) and each child's chat (`team.ts`).
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats, the mailboxes and the
  regenerate marks.
- `run.ts`: sends the request and prints the root's stream and every status
  change of the root and its children.
- `scripted/agent/lib/models.ts`: the test's models, copied over
  `agent/lib/models.ts`.

## Run

Docker runs the sandboxes. Set `OPENAI_API_KEY`. Create the catalog and the
workspace volumes, and bootstrap a Postgres database once:

```sh
docker volume create self-extending-skills
docker volume create self-extending-workspace
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-self-extending-agent-tree
```

`SKILLS_VOLUME` and `WORKSPACE_VOLUME` name other volumes. Build and serve
the app:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=tree-1
export TREE_USER=me TREE_PASSWORD=… OPERATOR_PASSWORD=…
npm run eve:build --workspace @deepagents/demo-zukhruf-self-extending-agent-tree
npm run eve:start --workspace @deepagents/demo-zukhruf-self-extending-agent-tree
```

Then, with the same environment:

```sh
node demo/zukhruf-self-extending-agent-tree/run.ts \
  "Build a TypeScript API with Hono. Use a reusable hono skill; commission it if missing."
```

## Verify

```sh
nx run @deepagents/demo-zukhruf-self-extending-agent-tree:test
nx run @deepagents/demo-zukhruf-self-extending-agent-tree:typecheck
```
