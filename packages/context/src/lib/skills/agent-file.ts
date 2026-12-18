import YAML from 'yaml';
import { z } from 'zod';

const NAME_REQUIRED = 'frontmatter name is required';
const DESCRIPTION_REQUIRED = 'frontmatter description is required';
const SKILLS_LIST = 'frontmatter skills must be a list of skill names';
const MAX_NAME_LENGTH = 256;
/**
 * Claude Code fields that narrow what the agent may do. Ignoring one would
 * run the agent with more power than its file grants, so the parser refuses
 * them until a consumer implements them.
 */
const NARROWING_FIELDS = ['tools', 'disallowedTools', 'permissionMode'];

const agentFrontmatter = z.object({
  name: z
    .string({
      error: (issue) =>
        issue.input == null
          ? NAME_REQUIRED
          : 'frontmatter name must be a string',
    })
    .min(1, { error: NAME_REQUIRED })
    .max(MAX_NAME_LENGTH, {
      error: `frontmatter name must have at most ${MAX_NAME_LENGTH} characters`,
    })
    .refine((name) => !name.includes(':'), {
      error: 'frontmatter name must not contain ":"',
    })
    .refine((name) => !name.startsWith('-'), {
      error: 'frontmatter name must not start with "-"',
    }),
  description: z
    .string({ error: DESCRIPTION_REQUIRED })
    .refine((description) => description.trim() !== '', {
      error: DESCRIPTION_REQUIRED,
    }),
  skills: z
    .array(
      z
        .string({ error: SKILLS_LIST })
        .refine((skill) => skill.trim() !== '', { error: SKILLS_LIST }),
      { error: SKILLS_LIST },
    )
    .optional(),
});

/** A Markdown agent file that is not a valid agent definition. */
export class AgentFileParseError extends Error {
  readonly code = 'DEEPAGENTS_CONTEXT_AGENT_FILE_INVALID';

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AgentFileParseError';
  }
}

/** The agent a Markdown agent file defines. */
export interface AgentFile {
  name: string;
  description: string;
  /** Skills to preload, distinct and in file order; absent when the file lists none. */
  skills?: readonly string[];
  /** The Markdown body after the frontmatter. */
  instructions: string;
}

/**
 * Parse a Markdown agent file in Claude Code's subagent format: YAML
 * frontmatter that opens on the first line, then the instructions as the
 * Markdown body. `name` and `description` are required; a name has at most
 * 256 characters, does not start with `-` and does not contain `:`, which is
 * reserved for plugin-scoped names. `skills` is a list of skill names.
 * `tools`, `disallowedTools` and `permissionMode` are refused, because they
 * would narrow what the agent may do; other frontmatter fields are ignored,
 * as Claude Code ignores a field it does not recognize. The filename plays no
 * part.
 *
 * @throws {AgentFileParseError} when the file is no valid agent definition.
 */
export function parseAgentFile(content: string): AgentFile {
  const [first, ...rest] = content
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const closing = rest.findIndex((line) => line.trimEnd() === '---');
  if (first?.trimEnd() !== '---' || closing === -1) {
    throw new AgentFileParseError('missing YAML frontmatter delimited by ---');
  }

  const fields = parseYaml(rest.slice(0, closing).join('\n')) ?? {};
  if (typeof fields !== 'object' || Array.isArray(fields)) {
    throw new AgentFileParseError('frontmatter must be a YAML map');
  }
  const narrowing = NARROWING_FIELDS.find((field) =>
    Object.hasOwn(fields, field),
  );
  if (narrowing !== undefined) {
    throw new AgentFileParseError(`frontmatter ${narrowing} is not supported`);
  }
  const parsed = agentFrontmatter.safeParse(fields);
  if (!parsed.success) {
    throw new AgentFileParseError(parsed.error.issues[0].message);
  }

  const instructions = rest
    .slice(closing + 1)
    .join('\n')
    .trim();
  if (instructions === '') {
    throw new AgentFileParseError('instructions cannot be empty');
  }

  const { name, description } = parsed.data;
  const skills = [...new Set(parsed.data.skills)];
  return {
    name,
    description,
    ...(skills.length > 0 ? { skills } : {}),
    instructions,
  };
}

function parseYaml(source: string): unknown {
  try {
    return YAML.parse(source);
  } catch (error) {
    if (!(error instanceof YAML.YAMLError)) throw error;
    throw new AgentFileParseError(`invalid YAML: ${error.message}`, {
      cause: error,
    });
  }
}
