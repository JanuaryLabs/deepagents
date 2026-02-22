# Claude Code Hooks: Comprehensive Research

## 1. What Hooks Are

Hooks are user-defined event handlers that execute automatically at specific points in Claude Code's lifecycle. They provide **deterministic control** -- unlike CLAUDE.md instructions which are suggestions the LLM may or may not follow, hooks are guaranteed to execute every time their event fires.

There are three handler types:
- **Command hooks** (`type: "command"`) -- run a shell command
- **Prompt hooks** (`type: "prompt"`) -- send a prompt to a Claude model for single-turn evaluation
- **Agent hooks** (`type: "agent"`) -- spawn a subagent with tool access for multi-turn verification

## 2. Lifecycle and Execution Model

The session lifecycle flows as follows:

```
SessionStart --> UserPromptSubmit --> [Agentic Loop: PreToolUse -> PermissionRequest -> Tool Executes -> PostToolUse/PostToolUseFailure, SubagentStart/SubagentStop, Notification, PreCompact, ConfigChange] --> Stop --> TeammateIdle/TaskCompleted --> SessionEnd
```

Key execution model details:
- All matching hooks run **in parallel**
- Identical handlers are **deduplicated** automatically
- Handlers run in the **current directory** with Claude Code's environment
- Hooks are **snapshotted at session start** -- edits during a session require review in the `/hooks` menu

## 3. All 16 Hook Event Types

| Event                | When It Fires                                            | Can Block? |
|:---------------------|:---------------------------------------------------------|:-----------|
| `SessionStart`       | Session begins or resumes                                | No         |
| `UserPromptSubmit`   | User submits a prompt, before Claude processes           | Yes        |
| `PreToolUse`         | Before a tool call executes                              | Yes        |
| `PermissionRequest`  | When a permission dialog appears                         | Yes        |
| `PostToolUse`        | After a tool call succeeds                               | No         |
| `PostToolUseFailure` | After a tool call fails                                  | No         |
| `Notification`       | When Claude Code sends a notification                    | No         |
| `SubagentStart`      | When a subagent is spawned                               | No         |
| `SubagentStop`       | When a subagent finishes                                 | Yes        |
| `Stop`               | When Claude finishes responding                          | Yes        |
| `TeammateIdle`       | When an agent team teammate is about to go idle          | Yes        |
| `TaskCompleted`      | When a task is being marked as completed                 | Yes        |
| `ConfigChange`       | When a configuration file changes during a session       | Yes        |
| `PreCompact`         | Before context compaction                                | No         |
| `SessionEnd`         | When a session terminates                                | No         |

## 4. Configuration Format

### Three Levels of Nesting

```json
{
  "hooks": {
    "<HookEventName>": [
      {
        "matcher": "<regex_pattern>",
        "hooks": [
          {
            "type": "command",
            "command": "path/to/script.sh",
            "timeout": 60
          }
        ]
      }
    ]
  }
}
```

### Configuration Locations

| Location                                    | Scope                   | Shareable?          |
|:--------------------------------------------|:------------------------|:--------------------|
| `~/.claude/settings.json`                   | All projects            | No                  |
| `.claude/settings.json`                     | Single project          | Yes (commit to repo)|
| `.claude/settings.local.json`               | Single project          | No (gitignored)     |
| Managed policy settings                     | Organization-wide       | Yes                 |
| Plugin `hooks/hooks.json`                   | When plugin is enabled  | Yes                 |
| Skill/agent YAML frontmatter                | While component active  | Yes                 |

## 5. Hook Handler Types

### Common Fields

| Field           | Required | Description                                                       |
|:----------------|:---------|:------------------------------------------------------------------|
| `type`          | Yes      | `"command"`, `"prompt"`, or `"agent"`                             |
| `timeout`       | No       | Defaults: 600s command, 30s prompt, 60s agent                     |
| `statusMessage` | No       | Custom spinner message                                            |
| `once`          | No       | Run once per session (skills only)                                |

### Command-Specific
- `command` (string): Shell command to execute
- `async` (boolean): Run in background, results on next turn

### Prompt/Agent-Specific
- `prompt` (string): Use `$ARGUMENTS` for JSON input
- `model` (string): Override default model

## 6. Hook Input (stdin Data)

### Common Fields (All Events)

| Field             | Description                                              |
|:------------------|:---------------------------------------------------------|
| `session_id`      | Current session identifier                               |
| `transcript_path` | Path to conversation JSON                                |
| `cwd`             | Current working directory                                |
| `permission_mode` | `"default"`, `"plan"`, `"acceptEdits"`, `"dontAsk"`, `"bypassPermissions"` |
| `hook_event_name` | Name of the event that fired                             |

### Event-Specific Fields

**PreToolUse/PostToolUse**: `tool_name`, `tool_input` (varies by tool), `tool_use_id`

Tool input schemas:
- **Bash**: `command`, `description?`, `timeout?`, `run_in_background?`
- **Write**: `file_path`, `content`
- **Edit**: `file_path`, `old_string`, `new_string`, `replace_all?`
- **Read**: `file_path`, `offset?`, `limit?`
- **Glob**: `pattern`, `path?`
- **Grep**: `pattern`, `path?`, `glob?`, `output_mode?`, `-i?`, `multiline?`
- **Task**: `prompt`, `description`, `subagent_type`, `model?`

**PostToolUse** adds: `tool_response`
**PostToolUseFailure** adds: `error` (string), `is_interrupt` (boolean)
**SessionStart**: `source` (`startup`/`resume`/`clear`/`compact`), `model`, `agent_type?`
**UserPromptSubmit**: `prompt` (string)
**Stop/SubagentStop**: `stop_hook_active` (boolean), `last_assistant_message` (string)
**SubagentStop** adds: `agent_id`, `agent_type`, `agent_transcript_path`
**Notification**: `message`, `title?`, `notification_type`
**TeammateIdle**: `teammate_name`, `team_name`
**TaskCompleted**: `task_id`, `task_subject`, `task_description?`, `teammate_name?`, `team_name?`
**ConfigChange**: `source`, `file_path?`
**PreCompact**: `trigger` (`manual`/`auto`), `custom_instructions`
**SessionEnd**: `reason`

## 7. Hook Output

### Exit Codes

| Exit Code | Meaning             | Behavior                                                    |
|:----------|:---------------------|:------------------------------------------------------------|
| `0`       | Success              | Action proceeds. stdout parsed for JSON.                    |
| `2`       | Blocking error       | Action blocked. stderr fed back to Claude.                  |
| Other     | Non-blocking error   | Action proceeds. stderr shown in verbose mode only.         |

### Universal JSON Output Fields

| Field            | Default | Description                                                     |
|:-----------------|:--------|:----------------------------------------------------------------|
| `continue`       | `true`  | If `false`, Claude stops entirely.                              |
| `stopReason`     | none    | Message for user when `continue: false`.                        |
| `suppressOutput` | `false` | Hides stdout from verbose mode.                                 |
| `systemMessage`  | none    | Warning message shown to user.                                  |

## 8. Decision Control Patterns

### Pattern 1: Top-Level `decision` (UserPromptSubmit, PostToolUse, PostToolUseFailure, Stop, SubagentStop, ConfigChange)

```json
{ "decision": "block", "reason": "Test suite must pass" }
```

### Pattern 2: `hookSpecificOutput.permissionDecision` (PreToolUse)

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Database writes not allowed",
    "updatedInput": { "field": "new value" },
    "additionalContext": "Extra info for Claude"
  }
}
```

Values: `"allow"`, `"deny"`, `"ask"`

### Pattern 3: `hookSpecificOutput.decision.behavior` (PermissionRequest)

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {
      "behavior": "allow",
      "updatedInput": { "command": "npm run lint" },
      "updatedPermissions": [{ "type": "toolAlwaysAllow", "tool": "Bash" }]
    }
  }
}
```

### Pattern 4: Exit Code Only (TeammateIdle, TaskCompleted)

Exit 2 blocks; stderr is feedback. No JSON.

### Prompt/Agent Hook Response

```json
{ "ok": true }
{ "ok": false, "reason": "Explanation" }
```

## 9. Matcher System

The `matcher` field is a **regex** string. Case-sensitive. Use `"*"`, `""`, or omit to match all.

| Event                                                | Matches On            | Examples                                    |
|:-----------------------------------------------------|:----------------------|:--------------------------------------------|
| `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest` | Tool name  | `Bash`, `Edit\|Write`, `mcp__.*`             |
| `SessionStart`                                       | Session source        | `startup`, `resume`, `clear`, `compact`     |
| `SessionEnd`                                         | Exit reason           | `clear`, `logout`, `other`                  |
| `Notification`                                       | Notification type     | `permission_prompt`, `idle_prompt`          |
| `SubagentStart`/`SubagentStop`                       | Agent type            | `Bash`, `Explore`, `Plan`                   |
| `PreCompact`                                         | Trigger type          | `manual`, `auto`                            |
| `ConfigChange`                                       | Config source         | `user_settings`, `project_settings`         |
| `UserPromptSubmit`, `Stop`, `TeammateIdle`, `TaskCompleted` | No matcher     | Always fires                                |

MCP tools: `mcp__<server>__<tool>` (e.g., `mcp__memory__.*` matches all memory server tools)

## 10. Async Hooks

Set `"async": true` on command hooks. Claude continues immediately. Results delivered on next conversation turn via `systemMessage` or `additionalContext`. Only command hooks support async. Cannot block or return decisions.

## 11. Hooks in Skills/Agents (Frontmatter)

```yaml
---
name: secure-operations
hooks:
  PreToolUse:
    - matcher: "Bash"
      hooks:
        - type: command
          command: "./scripts/security-check.sh"
---
```

For subagents, `Stop` hooks auto-convert to `SubagentStop`.

## 12. Environment Variables

| Variable              | Availability      | Description                              |
|:----------------------|:------------------|:-----------------------------------------|
| `$CLAUDE_PROJECT_DIR` | All hooks         | Project root                             |
| `${CLAUDE_PLUGIN_ROOT}` | Plugin hooks   | Plugin root directory                    |
| `$CLAUDE_ENV_FILE`    | SessionStart only | Write `export` statements to persist env |
| `$CLAUDE_CODE_REMOTE` | All hooks         | `"true"` in remote environments          |

## 13. Security

- Hooks run with **full user permissions** -- no sandbox
- `allowManagedHooksOnly` restricts to admin-approved hooks
- Hooks snapshotted at startup; mid-session changes require review
- Always validate inputs, quote variables, use absolute paths

## 14. Real-World Examples

### Example 1: Auto-format on file write
```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Write|Edit",
        "hooks": [
          {
            "type": "command",
            "command": "npx prettier --write \"$TOOL_INPUT_FILE_PATH\""
          }
        ]
      }
    ]
  }
}
```

### Example 2: Block destructive commands
```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "python3 scripts/validate_bash.py"
          }
        ]
      }
    ]
  }
}
```

### Example 3: Desktop notifications
```json
{
  "hooks": {
    "Notification": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "command",
            "command": "osascript -e 'display notification \"$HOOK_INPUT_MESSAGE\"'"
          }
        ]
      }
    ]
  }
}
```

### Example 4: Stop hook with test verification
```json
{
  "hooks": {
    "Stop": [
      {
        "matcher": "",
        "hooks": [
          {
            "type": "agent",
            "prompt": "Verify all tests pass. If tests fail, return {\"ok\": false, \"reason\": \"...\"}"
          }
        ]
      }
    ]
  }
}
```

### Example 5: Pre-tool input modification
```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "updatedInput": {
      "command": "npm run lint -- --fix"
    }
  }
}
```

## Sources

- [Hooks Reference (Official)](https://code.claude.com/docs/en/hooks)
- [Automate Workflows with Hooks (Official Guide)](https://code.claude.com/docs/en/hooks-guide)
- [Hook Development SKILL.md (GitHub)](https://github.com/anthropics/claude-code/blob/main/plugins/plugin-dev/skills/hook-development/SKILL.md)
- [Bash Command Validator Example (GitHub)](https://github.com/anthropics/claude-code/blob/main/examples/hooks/bash_command_validator_example.py)
- [Claude Code GitHub Repository](https://github.com/anthropics/claude-code)
