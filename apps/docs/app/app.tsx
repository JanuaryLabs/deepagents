import { DynamicCodeBlock } from 'fumadocs-ui/components/dynamic-codeblock';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import { Link, href } from 'react-router';

const packages = [
  {
    name: '@deepagents/agent',
    description:
      'Durable background agents: declarations, a queue-backed runtime, and plugins.',
    href: '/docs/agent',
  },
  {
    name: '@deepagents/text2sql',
    description:
      'Natural-language SQL with teachable context and caller-owned sandbox routing.',
    href: '/docs/text2sql',
  },
  {
    name: '@deepagents/context',
    description: 'Context and chat orchestration for LLM apps.',
    href: '/docs/context',
  },
  {
    name: '@deepagents/sandbox',
    description:
      'Places where an agent runs commands, apart from the host, and the tools that reach them.',
    href: '/docs/sandbox',
  },
];

const features = [
  {
    number: '01',
    title: 'Production-Ready',
    description:
      'Built for real workloads with proper error handling, retries, and observability.',
  },
  {
    number: '02',
    title: 'Composable',
    description:
      'Mix and match packages. Use only what you need. No monolithic frameworks.',
  },
  {
    number: '03',
    title: 'Battery Powered',
    description:
      'Built-in text-to-SQL, context, and tools. Everything you need out of the box.',
  },
];

const codeExamples = {
  agent: `import { openai } from '@ai-sdk/openai';
import {
  AgentRuntime,
  EmbeddedAgentStorage,
  defineAgent,
  defineSandbox,
  defineStack,
} from '@deepagents/agent';
import { role } from '@deepagents/context';
import { VirtualSandboxEnvironment } from '@deepagents/sandbox/virtual';

const assistant = defineAgent({
  name: 'Assistant',
  model: openai('gpt-5.4-mini'),
  sandbox: defineSandbox(new VirtualSandboxEnvironment()),
  instructions: [role('You are a helpful assistant.')],
});

const stack = defineStack(async (resources) => {
  await EmbeddedAgentStorage.install({ directory: '.agent' });
  return {
    storage: resources.use(
      await EmbeddedAgentStorage.open({ directory: '.agent' }),
    ),
    clock: globalThis,
  };
});

await using host = await new AgentRuntime(assistant).initialize(stack);
await using worker = await host.work();

const turn = await host.enqueue(
  { chatId: crypto.randomUUID(), userId: 'local' },
  {
    message: {
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text: 'What can Deep Agents do?' }],
    },
    trigger: 'submit-message',
  },
);`,

  text2sql: `import { groq } from '@ai-sdk/groq';
import { Text2Sql, toSql } from '@deepagents/text2sql';
import { Postgres } from '@deepagents/text2sql/postgres';

const adapter = new Postgres({
  execute: async (sql) => {
    /* run \`sql\` against your pg pool */
    return [];
  },
  grounding: [],
});

const text2sql = new Text2Sql({ adapters: { main: adapter } });

const fragments = await text2sql.index({ names: ['main'] });
await toSql({
  input: 'Show all customers',
  adapter,
  fragments,
  model: groq('gpt-oss-20b'),
});

// For multi-turn streaming chat, build the agent yourself with
// agent + chat from @deepagents/context — see /docs/text2sql.`,

  context: `import { open } from '@zukhruf/sqlite-open';
import { ContextEngine, role, user, XmlRenderer } from '@deepagents/context';
import { SqliteContextStore } from '@deepagents/context';

const db = open('./chat.db');
SqliteContextStore.declaration.apply(db, { rows: 'keep' });
SqliteContextStore.searchDeclaration.apply(db, { rows: 'replace' });

const context = new ContextEngine({
  store: new SqliteContextStore(db),
  chatId: 'session-1',
  userId: 'user-1',
});

context.set(role('You are helpful'), user('Hello'));
await context.resolve({ renderer: new XmlRenderer() });`,
};

function PackageCard({
  name,
  description,
  href,
}: {
  name: string;
  description: string;
  href: string;
}) {
  return (
    <Link to={href} className="package-card block">
      <div className="package-card-title">{name}</div>
      <div className="package-card-desc">{description}</div>
      <div className="package-card-arrow">--&gt;</div>
    </Link>
  );
}

function FeatureBlock({
  number,
  title,
  description,
}: {
  number: string;
  title: string;
  description: string;
}) {
  return (
    <div>
      <div className="feature-number">{number}</div>
      <div className="feature-title">{title}</div>
      <div className="feature-desc">{description}</div>
    </div>
  );
}

export default function HomePage() {
  return (
    <div className="brutalist-page">
      {/* Grain overlay */}
      <div className="grain" />

      {/* Hero Section */}
      <section
        style={{
          paddingTop: '6rem',
          paddingBottom: '4rem',
        }}
      >
        <div className="container-narrow">
          {/* Terminal with install commands */}
          <div style={{ maxWidth: '600px', marginBottom: '3rem' }}>
            <DynamicCodeBlock
              lang="bash"
              code={`npm install @deepagents/agent
npm install @deepagents/text2sql
npm install @deepagents/context`}
            />
          </div>

          {/* Package Usage Examples */}
          <div style={{ maxWidth: '700px', marginBottom: '3rem' }}>
            <Tabs items={['agent', 'text2sql', 'context']}>
              <Tab value="agent">
                <DynamicCodeBlock lang="ts" code={codeExamples.agent} />
              </Tab>
              <Tab value="text2sql">
                <DynamicCodeBlock lang="ts" code={codeExamples.text2sql} />
              </Tab>
              <Tab value="context">
                <DynamicCodeBlock lang="ts" code={codeExamples.context} />
              </Tab>
            </Tabs>
          </div>

          {/* Hero content */}
          <div style={{ maxWidth: '800px' }}>
            <h1 className="hero-title" style={{ marginBottom: '1.5rem' }}>
              DEEP
              <br />
              AGENTS
            </h1>
            <p className="text-fd-muted-foreground mb-10 max-w-[540px] font-sans text-xl leading-relaxed">
              AI-native building blocks for production systems. Composable
              packages for agents and natural language interfaces.
            </p>

            <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
              <Link
                to={href('/docs/*', { '*': 'agent' })}
                className="btn btn-primary"
              >
                Get Started
              </Link>
              <a
                href="https://github.com/JanuaryLabs/deepagents"
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-outline"
              >
                View Source
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Packages Section */}
      <section style={{ paddingTop: '4rem', paddingBottom: '4rem' }}>
        <div className="container-narrow">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              marginBottom: '2.5rem',
            }}
          >
            <h2 className="section-title">PACKAGES</h2>
            <span className="outline-text" aria-hidden="true">
              01
            </span>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
              gap: '1rem',
            }}
          >
            {packages.map((pkg) => (
              <PackageCard key={pkg.name} {...pkg} />
            ))}
          </div>
        </div>
      </section>

      <div className="container-narrow">
        <div className="section-divider" />
      </div>

      {/* Why Section */}
      <section style={{ paddingTop: '4rem', paddingBottom: '4rem' }}>
        <div className="container-narrow">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              marginBottom: '2.5rem',
            }}
          >
            <h2 className="section-title">WHY DEEP AGENTS</h2>
            <span className="outline-text" aria-hidden="true">
              02
            </span>
          </div>

          {/* Features terminal mockup */}
          <div style={{ marginBottom: '3rem', maxWidth: '700px' }}>
            <DynamicCodeBlock
              lang="ts"
              code={`const features = {
  production: "Built for real workloads",
  composable: "Use only what you need",
  batteryPowered: "Built-in text2sql and tools",
};`}
            />
          </div>

          {/* Feature blocks */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
              gap: '2.5rem',
            }}
          >
            {features.map((feature) => (
              <FeatureBlock key={feature.number} {...feature} />
            ))}
          </div>
        </div>
      </section>

      <div className="container-narrow">
        <div className="section-divider" />
      </div>

      {/* Quick Start Section */}
      <section style={{ paddingTop: '4rem', paddingBottom: '4rem' }}>
        <div className="container-narrow">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              marginBottom: '2.5rem',
            }}
          >
            <h2 className="section-title">QUICK START</h2>
            <span className="outline-text" aria-hidden="true">
              03
            </span>
          </div>

          <div style={{ maxWidth: '700px' }}>
            <DynamicCodeBlock lang="ts" code={codeExamples.agent} />
          </div>
        </div>
      </section>

      {/* Footer */}
      <footer className="footer">
        <div className="container-narrow">
          MIT LICENSE &bull; JANUARYLABS &bull; 2025
        </div>
      </footer>
    </div>
  );
}
