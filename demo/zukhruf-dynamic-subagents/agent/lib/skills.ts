import { type SkillPackageDefinition, defineSkill } from 'eve/skills';

import { parseFrontmatter } from '@deepagents/context';

import featureDevelopment from '../../skills/feature-development/SKILL.md?raw';

/** The demo's Markdown skills by name, read at `eve build`. */
const catalog = new Map(
  [featureDevelopment].map((file) => {
    const { frontmatter, body } = parseFrontmatter(file);
    return [
      frontmatter.name,
      defineSkill({ description: frontmatter.description, content: body }),
    ];
  }),
);

/** The skills an agent selects by name, which only its sessions are offered. */
export function skills(
  names: readonly string[],
): Record<string, SkillPackageDefinition> {
  return Object.fromEntries(
    names.map((name) => {
      const skill = catalog.get(name);
      if (skill === undefined) throw new Error(`no skill is named "${name}"`);
      return [name, skill];
    }),
  );
}
