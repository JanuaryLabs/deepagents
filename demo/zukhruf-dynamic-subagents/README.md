# demo-zukhruf-dynamic-subagents

A **coding agent with Markdown specialists** on self-hosted eve: the root is
defined in code, each specialist is a Markdown file, and a Markdown skill
reaches only the root.

```text
/root (coding-agent)
  ├─ code-explorer
  ├─ code-architect
  └─ code-reviewer
```

Each file in `subagents/` is an agent in Claude Code's subagent format: its
frontmatter gives the name, the description and the skills it selects, and
its body is its instructions. `agent/lib/specialists.ts` imports each file
with `?raw`, so `eve build` reads them: add a specialist with one import line
and build again. The root selects `skills/feature-development/SKILL.md` by
name; a specialist would select a skill in its frontmatter:

```md
---
name: reviewer
description: Reviews implementation changes.
skills:
  - feature-development
---
```

The root delegates without being asked (Codex's proactive multi-agent mode):
it calls `spawn_agent` with a specialist's name, then `wait_agent` until the
specialist's `FINAL_ANSWER` arrives. Specialists are advisory; the root owns
every file change.

## How it maps to eve

- The root and the specialists are team profiles of `@deepagents/eve/team`
  in one eve agent. A specialist has the root's tools and runs in the root's
  environment: each session gets its own Docker container, and every
  container mounts the same repository at `/agent/workspace`.
- `feature-development` is a profile skill of the root: eve 1.16.0 gives every
  profile the agent's skill files, so a skill only one profile has lives on
  that profile.
- eve discovers the agent at build, not at run: a running server reads no
  folder, so an edited Markdown agent or skill needs `eve build`.

## Files

- `subagents/*.md`, `skills/feature-development/SKILL.md`: the specialists
  and the root's skill.
- `agent/lib/root.ts`, `agent/lib/specialists.ts`: each agent type's
  instructions, tools and skills.
- `agent/lib/skills.ts`: the Markdown skills, selected by name.
- `agent/lib/workspace.ts`: the tools and the Docker environment over the
  mounted repository, built from `Dockerfile`.
- `agent/lib/models.ts`: each agent type's model.
- `agent/lib/team.ts`: the profiles, the team channel and tools, the mirror
  and the mailboxes.
- `agent/instructions/`, `agent/tools/`, `agent/skills/`: the profile's
  instructions, tools and skills, the mail drain and the team tools.
- `agent/sandbox.ts`: each session in its own container.
- `agent/instrumentation/mirror.ts`: the mirror's leader in every eve process.
- `agent/channels/deepagents.ts`: the chats; `agent/channels/eve.ts`: eve's
  session routes, for the mirror's client; `agent/channels/team.ts`: the
  channel each specialist's chat lives on.
- `world/index.ts`: the Postgres world on its own pool.
- `setup.ts`: the tables of the mirror, the chats, the mailboxes and the
  regenerate marks.
- `run.ts`: sends a request and prints the root's stream and every status
  change.
- `scripted/agent/lib/models.ts`: the test's models, copied over
  `agent/lib/models.ts`.

## Run

Docker runs the sandboxes. Set `OPENAI_API_KEY`. Bootstrap a Postgres
database once:

```sh
export DATABASE_URL=postgres://…
WORKFLOW_POSTGRES_URL=$DATABASE_URL node node_modules/@workflow/world-postgres/bin/setup.js
npm run setup --workspace @deepagents/demo-zukhruf-dynamic-subagents
```

Build and serve the app with the repository to work on:

```sh
export DATABASE_URL=postgres://… WORKFLOW_POSTGRES_DEPLOYMENT_ID=dynamic-1
export DYNAMIC_SUBAGENTS_USER=me DYNAMIC_SUBAGENTS_PASSWORD=… OPERATOR_PASSWORD=…
export DYNAMIC_SUBAGENTS_WORKSPACE=/absolute/path/to/repository
npm run eve:build --workspace @deepagents/demo-zukhruf-dynamic-subagents
npm run eve:start --workspace @deepagents/demo-zukhruf-dynamic-subagents
```

Then, with the same environment:

```sh
node demo/zukhruf-dynamic-subagents/run.ts "Add a health endpoint following the repository's existing conventions"
```

Every agent can modify files in the repository and its sandbox has network
access. Run it only on repositories and prompts you trust.

## Verify

```sh
nx run @deepagents/demo-zukhruf-dynamic-subagents:test
nx run @deepagents/demo-zukhruf-dynamic-subagents:typecheck
```
