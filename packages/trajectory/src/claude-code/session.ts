import { basename, dirname, join } from 'node:path';

const SUBAGENT_FILE = /^agent-(.+)\.jsonl$/;

/**
 * One Claude Code session: `<root>/projects/<project>/<session-id>.jsonl` and
 * its `<session-id>/` folder. Building one touches no disk. Where the session
 * sits in a /clear chain belongs to the run, not to the session: a reader
 * passes `ClaudeCodeStore.chain()`'s segment `run` to `read()` (ADR 0007).
 */
export class ClaudeCodeSession {
  readonly sessionId: string;
  readonly transcriptPath: string;

  /**
   * The session of a main transcript path, such as a hook's `transcript_path`.
   * Throws `TypeError` when the path is not a `<session-id>.jsonl` outside a
   * `subagents/` folder, as `new URL` throws on a bad URL.
   */
  constructor(transcriptPath: string) {
    const name = basename(transcriptPath);
    if (
      !name.endsWith('.jsonl') ||
      basename(dirname(transcriptPath)) === 'subagents'
    ) {
      throw new TypeError(
        `not a Claude Code main transcript (expected <session-id>.jsonl; a subagent file is a ClaudeCodeSubagent): ${transcriptPath}`,
      );
    }
    this.sessionId = name.slice(0, -'.jsonl'.length);
    this.transcriptPath = transcriptPath;
  }

  /** The folder that holds this session's subagent transcripts. */
  get subagentsPath(): string {
    return join(dirname(this.transcriptPath), this.sessionId, 'subagents');
  }

  /** The folder where Claude Code saves this session's tool outputs too large for the transcript. */
  get toolResultsPath(): string {
    return join(dirname(this.transcriptPath), this.sessionId, 'tool-results');
  }

  /** The memory folder of this session's project, beside its transcript. */
  get memoryPath(): string {
    return join(dirname(this.transcriptPath), 'memory');
  }
}

/**
 * One subagent's transcript: `<session-id>/subagents/agent-<agent-id>.jsonl`,
 * with its `.meta.json` beside it. A SubagentStop hook reads it from
 * `agent_transcript_path`. Building one touches no disk.
 */
export class ClaudeCodeSubagent {
  readonly agentId: string;
  /** The session that started this subagent. */
  readonly sessionId: string;
  readonly transcriptPath: string;

  /**
   * The subagent of a subagent transcript path, such as a hook's
   * `agent_transcript_path`. Throws `TypeError` when the path is not
   * `<session-id>/subagents/agent-<id>.jsonl`, as `new URL` throws on a bad URL.
   */
  constructor(transcriptPath: string) {
    const match = SUBAGENT_FILE.exec(basename(transcriptPath));
    const subagents = dirname(transcriptPath);
    if (!match || basename(subagents) !== 'subagents') {
      throw new TypeError(
        `not a Claude Code subagent transcript (expected <session-id>/subagents/agent-<id>.jsonl): ${transcriptPath}`,
      );
    }
    this.agentId = match[1];
    this.sessionId = basename(dirname(subagents));
    this.transcriptPath = transcriptPath;
  }

  /** The `.meta.json` file beside the transcript, which names the call that spawned it. */
  get metaPath(): string {
    return this.transcriptPath.replace(/\.jsonl$/, '.meta.json');
  }

  /** ATIF's per-document id of this subagent's trajectory. */
  get trajectoryId(): string {
    return `agent-${this.agentId}`;
  }
}
