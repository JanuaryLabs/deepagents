import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  type ContextFragment,
  MarkdownRenderer,
  TomlRenderer,
  ToonRenderer,
  XmlRenderer,
  fragment,
  hint,
  socraticPlan,
  verbatim,
} from '@deepagents/context';

describe('XmlRenderer', () => {
  const renderer = new XmlRenderer();

  it('should render simple object', () => {
    const fragment: ContextFragment = {
      name: 'styleGuide',
      data: { prefer: 'CTEs', never: 'subqueries' },
    };
    const result = renderer.render([fragment]);
    const expected = `<styleGuide>
  <prefer>CTEs</prefer>
  <never>subqueries</never>
</styleGuide>`;
    assert.strictEqual(result, expected);
  });

  it('should render object with array', () => {
    const fragment: ContextFragment = {
      name: 'workflow',
      data: { task: 'Analysis', steps: ['step1', 'step2'] },
    };
    const result = renderer.render([fragment]);
    const expected = `<workflow>
  <task>Analysis</task>
  <steps>
    <step>step1</step>
    <step>step2</step>
  </steps>
</workflow>`;
    assert.strictEqual(result, expected);
  });

  it('should skip null and undefined values', () => {
    const fragment: ContextFragment = {
      name: 'config',
      data: { enabled: true, disabled: null, missing: undefined },
    };
    const result = renderer.render([fragment]);
    const expected = `<config>
  <enabled>true</enabled>
</config>`;
    assert.strictEqual(result, expected);
  });

  it('should escape XML special characters', () => {
    const fragment: ContextFragment = {
      name: 'test',
      data: { content: '<tag> & "quote"' },
    };
    const result = renderer.render([fragment]);
    assert.ok(result.includes('&lt;tag&gt; &amp; &quot;quote&quot;'));
  });
});

describe('MarkdownRenderer', () => {
  const renderer = new MarkdownRenderer();

  it('should render simple object', () => {
    const fragment: ContextFragment = {
      name: 'styleGuide',
      data: { prefer: 'CTEs', never: 'subqueries' },
    };
    const result = renderer.render([fragment]);
    const expected = `## Style Guide
- **prefer**: CTEs
- **never**: subqueries`;
    assert.strictEqual(result, expected);
  });

  it('should render object with array', () => {
    const fragment: ContextFragment = {
      name: 'workflow',
      data: { task: 'Analysis', steps: ['step1', 'step2'] },
    };
    const result = renderer.render([fragment]);
    const expected = `## Workflow
- **task**: Analysis
- **steps**:
  - step1
  - step2`;
    assert.strictEqual(result, expected);
  });

  it('should skip null and undefined values', () => {
    const fragment: ContextFragment = {
      name: 'config',
      data: { enabled: true, disabled: null, missing: undefined },
    };
    const result = renderer.render([fragment]);
    const expected = `## Config
- **enabled**: true`;
    assert.strictEqual(result, expected);
  });

  it('should convert camelCase to Title Case', () => {
    const fragment: ContextFragment = {
      name: 'myStyleGuide',
      data: { test: 'value' },
    };
    const result = renderer.render([fragment]);
    assert.ok(result.includes('## My Style Guide'));
  });
});

describe('TomlRenderer', () => {
  const renderer = new TomlRenderer();

  it('should render simple object', () => {
    const fragment: ContextFragment = {
      name: 'styleGuide',
      data: { prefer: 'CTEs', never: 'subqueries' },
    };
    const result = renderer.render([fragment]);
    const expected = `[styleGuide]
prefer = "CTEs"
never = "subqueries"`;
    assert.strictEqual(result, expected);
  });

  it('should render object with array', () => {
    const fragment: ContextFragment = {
      name: 'workflow',
      data: { task: 'Analysis', steps: ['step1', 'step2'] },
    };
    const result = renderer.render([fragment]);
    const expected = `[workflow]
task = "Analysis"
steps = ["step1", "step2"]`;
    assert.strictEqual(result, expected);
  });

  it('should skip null and undefined values', () => {
    const fragment: ContextFragment = {
      name: 'config',
      data: { enabled: true, disabled: null, missing: undefined },
    };
    const result = renderer.render([fragment]);
    const expected = `[config]
enabled = true`;
    assert.strictEqual(result, expected);
  });

  it('should handle nested objects', () => {
    const fragment: ContextFragment = {
      name: 'database',
      data: {
        host: 'localhost',
        settings: { timeout: 30, retry: true },
      },
    };
    const result = renderer.render([fragment]);
    const expected = `[database]
host = "localhost"

[database.settings]
timeout = 30
retry = true`;
    assert.strictEqual(result, expected);
  });

  it('should escape quotes in strings', () => {
    const fragment: ContextFragment = {
      name: 'test',
      data: { message: 'Hello "world"' },
    };
    const result = renderer.render([fragment]);
    assert.ok(result.includes('message = "Hello \\"world\\""'));
  });
});

describe('verbatim fragment', () => {
  const literal = `<skills_instructions>
## Skills
Read a skill's "SKILL.md" & follow it when a < b.
  - nested: keep this indent
</skills_instructions>`;

  const around: ContextFragment[] = [
    { name: 'hint', data: 'Keep it short & clear' },
    verbatim(literal),
    { name: 'style', data: { prefer: 'CTEs' } },
  ];

  it('XmlRenderer emits the text as-is between its escaped siblings', () => {
    const result = new XmlRenderer().render(around);
    assert.strictEqual(
      result,
      `<hint>Keep it short &amp; clear</hint>
<skills_instructions>
## Skills
Read a skill's "SKILL.md" & follow it when a < b.
  - nested: keep this indent
</skills_instructions>
<style>
  <prefer>CTEs</prefer>
</style>`,
    );
  });

  it('MarkdownRenderer emits the text as-is without a section heading', () => {
    const result = new MarkdownRenderer().render(around);
    assert.strictEqual(
      result,
      `## Hint
Keep it short & clear

<skills_instructions>
## Skills
Read a skill's "SKILL.md" & follow it when a < b.
  - nested: keep this indent
</skills_instructions>

## Style
- **prefer**: CTEs`,
    );
  });

  it('TomlRenderer emits the text as-is, not as a quoted string', () => {
    const result = new TomlRenderer().render(around);
    assert.strictEqual(
      result,
      `hint = "Keep it short & clear"

<skills_instructions>
## Skills
Read a skill's "SKILL.md" & follow it when a < b.
  - nested: keep this indent
</skills_instructions>

[style]
prefer = "CTEs"`,
    );
  });

  it('ToonRenderer emits the text as-is, not as a quoted value', () => {
    const result = new ToonRenderer().render(around);
    assert.strictEqual(
      result,
      `hint: Keep it short & clear
<skills_instructions>
## Skills
Read a skill's "SKILL.md" & follow it when a < b.
  - nested: keep this indent
</skills_instructions>
style:
  prefer: CTEs`,
    );
  });

  it('every renderer refuses a verbatim fragment nested in another fragment', () => {
    const nested = [fragment('instructions', verbatim(literal))];
    const refusal = {
      message:
        'A verbatim fragment renders only at the top level, but one is nested in "instructions"',
    };
    assert.throws(() => new XmlRenderer().render(nested), refusal);
    assert.throws(() => new MarkdownRenderer().render(nested), refusal);
    assert.throws(() => new TomlRenderer().render(nested), refusal);
    assert.throws(() => new ToonRenderer().render(nested), refusal);
  });

  it('refuses empty text', () => {
    assert.throws(() => verbatim(''), {
      message: 'verbatim() needs non-empty text',
    });
  });
});

describe('fragment data: one value or a list the caller wrote', () => {
  const t = (name: string) => fragment('t', { name });

  it('refuses several loose values at compile time', () => {
    // @ts-expect-error several values must be written as one list
    const loose = () => fragment('x', 'a', 'b');
    assert.strictEqual(typeof loose, 'function');
  });

  it('XmlRenderer renders a list of one fragment as that fragment', () => {
    assert.strictEqual(
      new XmlRenderer().render([fragment('x', [t('a')])]),
      `<x>
  <t>
    <name>a</name>
  </t>
</x>`,
    );
  });

  it('XmlRenderer wraps each fragment child once', () => {
    assert.strictEqual(
      new XmlRenderer().render([fragment('x', t('a'), t('b'))]),
      `<x>
  <t>
    <name>a</name>
  </t>
  <t>
    <name>b</name>
  </t>
</x>`,
    );
  });

  it('XmlRenderer renders a nested list of one fragment as that fragment', () => {
    assert.strictEqual(
      new XmlRenderer().render([fragment('root', fragment('x', [t('a')]))]),
      `<root>
  <x>
    <t>
      <name>a</name>
    </t>
  </x>
</root>`,
    );
  });

  it('XmlRenderer wraps each nested fragment child once', () => {
    assert.strictEqual(
      new XmlRenderer().render([
        fragment('root', fragment('x', t('a'), t('b'))),
      ]),
      `<root>
  <x>
    <t>
      <name>a</name>
    </t>
    <t>
      <name>b</name>
    </t>
  </x>
</root>`,
    );
  });

  it('XmlRenderer keeps a mixed list in its written order', () => {
    assert.strictEqual(
      new XmlRenderer().render([
        { name: 'plan_instructions', data: ['A', hint('h'), 'B'] },
      ]),
      `<plan_instructions>
  <plan_instruction>A</plan_instruction>
  <hint>h</hint>
  <plan_instruction>B</plan_instruction>
</plan_instructions>`,
    );
  });

  it('socraticPlan instructions render in their written order', () => {
    const rendered = new XmlRenderer().render([socraticPlan.instructions()]);
    const children = [...rendered.matchAll(/^ {2}<(\w+)>/gm)].map(
      ([, tag]) => tag,
    );
    assert.deepStrictEqual(children, [
      'plan_instruction',
      'socratic_inquiry',
      'plan_instruction',
      'plan_instruction',
    ]);
  });

  it('XmlRenderer keeps the item tag of a one-item list at the top level', () => {
    assert.strictEqual(
      new XmlRenderer().render([
        { name: 'values', data: ['a'] },
        { name: 'tables', data: [{ name: 'a' }] },
      ]),
      `<values>
  <value>a</value>
</values>
<tables>
  <table>
    <name>a</name>
  </table>
</tables>`,
    );
  });

  it('XmlRenderer and MarkdownRenderer render a list of lists as nested items', () => {
    const rows: ContextFragment[] = [
      {
        name: 'rows',
        data: [
          [1, 2],
          [3, 4],
        ],
      },
    ];
    assert.strictEqual(
      new XmlRenderer().render(rows),
      `<rows>
  <row>
    <row>1</row>
    <row>2</row>
  </row>
  <row>
    <row>3</row>
    <row>4</row>
  </row>
</rows>`,
    );
    assert.strictEqual(
      new MarkdownRenderer().render(rows),
      `## Rows
- **row**:
  - 1
  - 2
- **row**:
  - 3
  - 4`,
    );
  });

  it('MarkdownRenderer renders a list of one fragment as that fragment', () => {
    assert.strictEqual(
      new MarkdownRenderer().render([fragment('x', [t('a')])]),
      `## X
- **t**:
  - **name**: a`,
    );
  });

  it('MarkdownRenderer renders an object child as its entries', () => {
    assert.strictEqual(
      new MarkdownRenderer().render([fragment('x', { name: 'a' })]),
      `## X
- **name**: a`,
    );
  });

  it('MarkdownRenderer renders objects in a list under the singular key', () => {
    assert.strictEqual(
      new MarkdownRenderer().render([
        { name: 'tables', data: [{ name: 'a' }, { name: 'b' }] },
      ]),
      `## Tables
- **table**:
  - **name**: a
- **table**:
  - **name**: b`,
    );
  });

  it('TomlRenderer renders a list of one fragment as an array of tables', () => {
    assert.strictEqual(
      new TomlRenderer().render([fragment('x', [t('a')])]),
      `[[x]]

[x.t]
name = "a"`,
    );
  });

  it('TomlRenderer renders each fragment child as one table of the array', () => {
    assert.strictEqual(
      new TomlRenderer().render([fragment('x', t('a'), t('b'))]),
      `[[x]]

[x.t]
name = "a"

[[x]]

[x.t]
name = "b"`,
    );
  });

  it('TomlRenderer renders an object child as a table', () => {
    assert.strictEqual(
      new TomlRenderer().render([fragment('x', { name: 'a' })]),
      `[x]
name = "a"`,
    );
  });

  it('TomlRenderer keeps the plain values of a list that also holds fragments', () => {
    assert.strictEqual(
      new TomlRenderer().render([
        { name: 'plan_instructions', data: ['A', hint('h'), 'B'] },
      ]),
      `[[plan_instructions]]
plan_instruction = "A"

[[plan_instructions]]
hint = "h"

[[plan_instructions]]
plan_instruction = "B"`,
    );
  });

  it('TomlRenderer renders a list of objects as an array of tables', () => {
    assert.strictEqual(
      new TomlRenderer().render([
        { name: 'tables', data: [{ name: 'a' }, { name: 'b' }] },
      ]),
      `[[tables]]
name = "a"

[[tables]]
name = "b"`,
    );
  });

  it('ToonRenderer renders a list of one fragment as that fragment', () => {
    assert.strictEqual(
      new ToonRenderer().render([fragment('x', [t('a')])]),
      `x[1]:
  - t:
      name: a`,
    );
  });

  it('ToonRenderer renders each fragment child once', () => {
    assert.strictEqual(
      new ToonRenderer().render([fragment('x', t('a'), t('b'))]),
      `x[2]:
  - t:
      name: a
  - t:
      name: b`,
    );
  });

  it('ToonRenderer renders an object child as its entries', () => {
    assert.strictEqual(
      new ToonRenderer().render([fragment('x', { name: 'a' })]),
      `x:
  name: a`,
    );
  });

  it('ToonRenderer keeps the values of a list fragment inside a list', () => {
    assert.strictEqual(
      new ToonRenderer().render([
        { name: 'root', data: [{ name: 'task', data: ['Do it.'] }] },
      ]),
      `root[1]:
  - task[1]: Do it.`,
    );
  });
});
