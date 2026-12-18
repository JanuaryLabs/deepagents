import { defineDynamic, defineSkill } from 'eve/skills';

import { SkillParseError, parseSkillFrontmatter } from '@deepagents/context';

/**
 * The shared catalog: each `skills/<name>/SKILL.md` in the session's sandbox,
 * reread whenever the history grows, so a skill the Skill Authority
 * publishes is listed on the next model call of every session.
 */
export default defineDynamic(async (ctx) => {
  const length = (await ctx.messages()).length;
  const published = await ctx.memo(
    ['catalog', ctx.session.id, length],
    async () => {
      const sandbox = await ctx.getSandbox();
      const { stdout } = await sandbox.run({ command: 'ls skills' });
      const found = [];
      for (const directory of stdout.split('\n').filter(Boolean)) {
        const content = await sandbox.readTextFile({
          path: `skills/${directory}/SKILL.md`,
        });
        if (content === null) continue;
        try {
          found.push({
            ...parseSkillFrontmatter(content, directory),
            content,
          });
        } catch (error) {
          if (!(error instanceof SkillParseError)) throw error;
        }
      }
      return found;
    },
  );
  if (published.length === 0) return null;
  return Object.fromEntries(
    published.map(({ name, description, content }) => [
      name,
      defineSkill({ description, content }),
    ]),
  );
});
