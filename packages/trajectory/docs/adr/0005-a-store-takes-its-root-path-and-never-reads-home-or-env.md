# A store takes its root path and never reads HOME or env

Status: ruled by Ezz on 2026-11-27 (deepagents #6107). Since 2026-11-27 a check enforces it: the `packages/trajectory/src` block of the root `eslint.config.mjs` runs `island/no-ambient-time` and restricts `process.env`, `os.homedir` and the `homedir` import (proved on a probe file: all five reads flagged). Amended on 2026-11-27 (3a7b077a): the block bans any import of `node:os`, `os`, `node:process` and `process`, so an aliased or destructured read of the home folder or the environment is caught too.

Note of 2026-12-17 (deepagents #8579): Claude Code's location rule (`CLAUDE_CONFIG_DIR` when set and not empty, else `<HOME>/.claude`) lives in the pure function `claudeCodeRoot(env)`. The host passes its env and home, `new ClaudeCodeStore({ root: claudeCodeRoot({ ...process.env, HOME: homedir() }) })`, so the store still requires `root` and the package still reads no ambient state.

## Context

Every reader surveyed finds the store on its own:

- letta defaults to "the source's standard local location";
- the Claude Agent SDK reads `CLAUDE_CONFIG_DIR`;
- franken probes `~/.claude`, `~/.config/claude` and the Claude Desktop folders.

The maintainer's libraries take the clock, env and paths as required inputs with no default (zukhruf ADR 0004, coding:lib-creator step 3). Tests need fixture roots. A sandboxed run has a different home.

## Decision

- `new ClaudeCodeStore({ root })` and `new CodexStore({ root })` require the root. The package never reads `os.homedir()`, `process.env` or the clock.
- `sessions({ since })` takes the time as a `Date`.

## Consequences

- A test opens a fixture folder.
- A caller writes `join(homedir(), '.claude')` once. Claude Desktop's session folders are a second root the caller can open the same way.
