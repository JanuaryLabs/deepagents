import assert from 'node:assert';
import { describe, it } from 'node:test';

import { type AvailableSkill, BM25Classifier } from '@deepagents/context';

function makeSkill(name: string, description: string): AvailableSkill {
  return {
    name,
    description,
    path: `/skills/${name}/SKILL.md`,
  };
}

const testSkills: AvailableSkill[] = [
  makeSkill(
    'deploy-helper',
    'Assists with deployment workflows and CI/CD pipelines',
  ),
  makeSkill('docker-expert', 'Docker containerization and multi-stage builds'),
  makeSkill('api-route', 'Create or extend Hono backend API routes'),
  makeSkill(
    'react-email',
    'Creating HTML email templates with React components',
  ),
  makeSkill(
    'sql-optimization',
    'SQL query optimization and indexing strategies',
  ),
  makeSkill('seo-audit', 'Audit and diagnose SEO issues on websites'),
  makeSkill('pricing-strategy', 'Help with pricing decisions and monetization'),
  makeSkill('commit', 'Write conventional commit messages'),
  makeSkill('brainstorming', 'Help turn ideas into designs through dialogue'),
  makeSkill('code-review', 'Review code for bugs and quality issues'),
];

describe('BM25Classifier', () => {
  it('returns relevant items for a matching query', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('deploy my docker container');

    assert.ok(matches.length > 0, 'Should return at least one match');

    const matchNames = matches.map((m) => m.item.name);
    assert.ok(
      matchNames.includes('docker-expert') ||
        matchNames.includes('deploy-helper'),
      'Should match deployment or docker skills',
    );
  });

  it('returns scores in descending order', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('deploy docker container to production');

    const scores = matches.map(({ score }) => score);
    assert.deepStrictEqual(
      scores,
      scores.toSorted((left, right) => right - left),
      'each score should be >= the score after it',
    );
  });

  it('respects topN limit', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('help me with code', { topN: 3 });

    assert.ok(
      matches.length <= 3,
      `Expected at most 3 matches, got ${matches.length}`,
    );
  });

  it('filters by threshold', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('deploy', { threshold: 0.5 });

    assert.deepStrictEqual(
      matches.filter(({ score }) => !(score > 0.5)),
      [],
      'every match should have a score > 0.5',
    );
  });

  it('returns empty array for unrelated query', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('xyzzyplugh');

    assert.strictEqual(matches.length, 0);
  });

  it('returns empty array for empty query', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('');

    assert.strictEqual(matches.length, 0);
  });

  it('defaults topN to 5', () => {
    const classifier = new BM25Classifier(testSkills);
    const matches = classifier.match('help');

    assert.ok(
      matches.length <= 5,
      `Expected at most 5 matches, got ${matches.length}`,
    );
  });
});
