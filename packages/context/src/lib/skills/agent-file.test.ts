import { describe, it } from '@zukhruf/parameterized-test';
import assert from 'node:assert';

import { AgentFileParseError, parseAgentFile } from '@deepagents/context';

describe('parseAgentFile()', () => {
  it('reads the name, description and skills, and the body as instructions', () => {
    const agent = parseAgentFile(`---
name: api-developer
description: Implement API endpoints following team conventions
skills:
  - api-conventions
  - error-handling-patterns
---

Implement API endpoints.

Follow the preloaded skills.
`);

    assert.deepStrictEqual(agent, {
      name: 'api-developer',
      description: 'Implement API endpoints following team conventions',
      skills: ['api-conventions', 'error-handling-patterns'],
      instructions: 'Implement API endpoints.\n\nFollow the preloaded skills.',
    });
  });

  it('leaves skills out when the file lists none', () => {
    const withoutSkills = parseAgentFile(
      '---\nname: reviewer\ndescription: Reviews code.\n---\n\nReview.\n',
    );
    const emptySkills = parseAgentFile(
      '---\nname: reviewer\ndescription: Reviews code.\nskills: []\n---\n\nReview.\n',
    );

    assert.deepStrictEqual(withoutSkills, {
      name: 'reviewer',
      description: 'Reviews code.',
      instructions: 'Review.',
    });
    assert.deepStrictEqual(emptySkills, withoutSkills);
  });

  it('keeps the first of repeated skill names, as Claude Code preloads distinct names', () => {
    const agent = parseAgentFile(
      '---\nname: reviewer\ndescription: Reviews code.\nskills: [lint, test, lint]\n---\n\nReview.\n',
    );

    assert.deepStrictEqual(agent.skills, ['lint', 'test']);
  });

  it('ignores frontmatter fields it does not read, as Claude Code does', () => {
    const agent = parseAgentFile(`---
name: code-reviewer
description: Reviews code for quality and best practices
model: sonnet
color: blue
---

You are a code reviewer.
`);

    assert.deepStrictEqual(agent, {
      name: 'code-reviewer',
      description: 'Reviews code for quality and best practices',
      instructions: 'You are a code reviewer.',
    });
  });

  it('reads a file with Windows line endings', () => {
    const agent = parseAgentFile(
      '---\r\nname: reviewer\r\ndescription: Reviews code.\r\n---\r\n\r\nReview.\r\n',
    );

    assert.deepStrictEqual(agent, {
      name: 'reviewer',
      description: 'Reviews code.',
      instructions: 'Review.',
    });
  });

  void it.each(
    [
      ['no frontmatter', '# Reviewer\n\nReview.\n', /missing YAML frontmatter/],
      [
        'frontmatter that does not open on the first line',
        '\n---\nname: reviewer\ndescription: Reviews code.\n---\n\nReview.\n',
        /missing YAML frontmatter/,
      ],
      [
        'unclosed frontmatter',
        '---\nname: reviewer\ndescription: Reviews code.\n',
        /missing YAML frontmatter/,
      ],
      [
        'frontmatter that is not a YAML map',
        '---\n- reviewer\n---\n\nReview.\n',
        /frontmatter must be a YAML map/,
      ],
      [
        'no name',
        '---\ndescription: Reviews code.\n---\n\nReview.\n',
        /frontmatter name is required/,
      ],
      [
        'an empty name',
        "---\nname: ''\ndescription: Reviews code.\n---\n\nReview.\n",
        /frontmatter name is required/,
      ],
      [
        'a name that is not a string',
        '---\nname: 42\ndescription: Reviews code.\n---\n\nReview.\n',
        /frontmatter name must be a string/,
      ],
      [
        'a name with the reserved ":"',
        '---\nname: plugin:reviewer\ndescription: Reviews code.\n---\n\nReview.\n',
        /frontmatter name must not contain ":"/,
      ],
      [
        'a name that starts with "-"',
        '---\nname: -reviewer\ndescription: Reviews code.\n---\n\nReview.\n',
        /frontmatter name must not start with "-"/,
      ],
      [
        'a name longer than 256 characters',
        `---\nname: ${'r'.repeat(257)}\ndescription: Reviews code.\n---\n\nReview.\n`,
        /frontmatter name must have at most 256 characters/,
      ],
      [
        'no description',
        '---\nname: reviewer\n---\n\nReview.\n',
        /frontmatter description is required/,
      ],
      [
        'a blank description',
        "---\nname: reviewer\ndescription: '  '\n---\n\nReview.\n",
        /frontmatter description is required/,
      ],
      [
        'skills that are not a list',
        '---\nname: reviewer\ndescription: Reviews code.\nskills: lint\n---\n\nReview.\n',
        /frontmatter skills must be a list of skill names/,
      ],
      [
        'a blank skill name',
        "---\nname: reviewer\ndescription: Reviews code.\nskills: [lint, ' ']\n---\n\nReview.\n",
        /frontmatter skills must be a list of skill names/,
      ],
      [
        'tools, which would narrow what the agent may do',
        '---\nname: reviewer\ndescription: Reviews code.\ntools: Read, Grep\n---\n\nReview.\n',
        /frontmatter tools is not supported/,
      ],
      [
        'disallowedTools, which would narrow what the agent may do',
        '---\nname: reviewer\ndescription: Reviews code.\ndisallowedTools: Write\n---\n\nReview.\n',
        /frontmatter disallowedTools is not supported/,
      ],
      [
        'permissionMode, which would narrow what the agent may do',
        '---\nname: reviewer\ndescription: Reviews code.\npermissionMode: plan\n---\n\nReview.\n',
        /frontmatter permissionMode is not supported/,
      ],
      [
        'no instructions',
        '---\nname: reviewer\ndescription: Reviews code.\n---\n\n  \n',
        /instructions cannot be empty/,
      ],
    ] as const,
    ([problem, content, message]) =>
      it(`refuses a file with ${problem}`, () => {
        assert.throws(
          () => parseAgentFile(content),
          (error) => {
            assert.ok(error instanceof AgentFileParseError);
            assert.strictEqual(
              error.code,
              'DEEPAGENTS_CONTEXT_AGENT_FILE_INVALID',
            );
            assert.match(error.message, message);
            return true;
          },
        );
      }),
  );

  it('refuses YAML that does not parse, with the parser error as the cause', () => {
    assert.throws(
      () =>
        parseAgentFile(
          '---\nname: reviewer\ndescription: [unclosed\n---\n\nReview.\n',
        ),
      (error: unknown) =>
        error instanceof AgentFileParseError &&
        /invalid YAML/.test(error.message) &&
        Error.isError(error.cause),
    );
  });
});
