import nx from '@nx/eslint-plugin';
import zukhruf from '@zukhruf/eslint';
import modernNode from '@zukhruf/eslint/modern-node';
import island, { manifest, moduleBoundaries } from '@zukhruf/eslint/nx';
import { defineConfig } from 'eslint/config';

const typescript = ['**/*.ts', '**/*.tsx', '**/*.cts', '**/*.mts'];
const source = [...typescript, '**/*.js', '**/*.jsx', '**/*.cjs', '**/*.mjs'];
const reactClock = 'packages/react/{genai,input}/src/**/*.{ts,tsx}';
const trajectorySource = 'packages/trajectory/src/**/*.ts';
const tests = ['**/*.{test,spec}.{ts,tsx,cts,mts,js,jsx,cjs,mjs}'];

export default defineConfig(
  nx.configs['flat/base'],
  // .codex holds Codex skills and their asset templates, not this repo's code.
  { ignores: ['**/.venv', '.codex/**'] },
  {
    plugins: { zukhruf, manifest },
    extends: [
      'zukhruf/base',
      'zukhruf/tests',
      'zukhruf/shadcn',
      'zukhruf/hono',
      'zukhruf/github-actions',
      'manifest/recommended',
    ],
  },
  // Modern Node is for code that runs on Node: MDN marks Error.isError limited
  // availability, so its fix can throw in a browser. These run in browsers,
  // including what @deepagents/context/browser and @deepagents/elements give
  // to the React packages at run time. basePath stays the root, so the globs
  // also hold in a project whose eslint.config spreads this one.
  {
    basePath: import.meta.dirname,
    ignores: [
      'apps/docs/**',
      'packages/devtool/history/**',
      'packages/devtool/host/ui/**',
      'packages/elements/src/index.ts',
      'packages/elements/src/lib/**',
      'packages/react/**',
      'packages/context/src/browser.ts',
      'packages/context/src/lib/codec/codec.ts',
      'packages/context/src/lib/codec/serialized-codec.ts',
      'packages/context/src/lib/codec/serialized-fragments.ts',
      'packages/context/src/lib/estimate.ts',
      'packages/context/src/lib/fragments.ts',
      'packages/context/src/lib/fragments/domain.ts',
      'packages/context/src/lib/fragments/message/user.ts',
      'packages/context/src/lib/fragments/reminders/src/reminders.ts',
      'packages/context/src/lib/fragments/user.ts',
      'packages/context/src/lib/render.ts',
      'packages/context/src/lib/renderers/abstract.renderer.ts',
      'packages/context/src/lib/skills/fragments.ts',
      'packages/context/src/lib/soul/fragments.ts',
      'packages/context/src/lib/store/store.ts',
      'packages/context/src/lib/stream-buffer.ts',
      'packages/context/src/lib/stream/stream-store.ts',
      'packages/context/src/lib/text.ts',
      'packages/context/src/lib/visualize.ts',
    ],
    plugins: { 'modern-node': modernNode },
    extends: ['modern-node/recommended'],
  },
  {
    files: ['**/*.ts', '**/*.tsx', '**/*.js', '**/*.jsx'],
    rules: {
      '@nx/enforce-module-boundaries': [
        'error',
        moduleBoundaries({
          depConstraints: [
            {
              sourceTag: 'npm:public',
              onlyDependOnLibsWithTags: ['npm:public'],
            },
            // The gap layer runs on any engine, so it never imports ours
            // (sessions ADR 0001), nor eve's npm packages (eve ADR 0001).
            {
              sourceTag: 'scope:gap',
              notDependOnLibsWithTags: ['scope:engine'],
              bannedExternalImports: ['eve', 'eve/*', '@workflow/*'],
            },
            // The two engines never import each other while both exist (eve ADR 0001).
            {
              sourceTag: 'engine:eve',
              notDependOnLibsWithTags: ['engine:legacy'],
            },
            {
              sourceTag: 'engine:legacy',
              notDependOnLibsWithTags: ['engine:eve'],
            },
          ],
        }),
      ],
    },
  },
  {
    files: [
      '**/*.eval.ts',
      '**/*.{test,spec,fixture}.{ts,tsx,js,jsx}',
      '**/{test,tests}/**/*.{ts,tsx,js,jsx}',
      // A probe script runs the built package through its public entrypoints.
      '**/scripts/probe-*.ts',
    ],
    rules: {
      '@nx/enforce-module-boundaries': 'off',
    },
  },
  {
    files: source,
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { ignoreUsingDeclarations: true },
      ],
      // @zukhruf/eslint's base turns these off; they were warnings here
      // before the move, and stay warnings.
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',
    },
  },
  {
    // A code block's line is its position in the code: lines only append while
    // the code streams and never reorder, the case where React keys by index.
    files: ['**/react/genai/src/lib/elements/code-block.tsx'],
    rules: { '@eslint-react/no-array-index-key': 'off' },
  },
  // A React component or hook gets the clock from useClock of @zukhruf/ui
  // (zukhruf ui ADR 0001); other library code takes the time from its caller
  // (zukhruf root ADR 0004).
  {
    basePath: import.meta.dirname,
    files: [reactClock],
    ignores: tests,
    plugins: { island },
    settings: { island: { libraries: [reactClock] } },
    rules: { 'island/no-ambient-time': 'error' },
  },
  // @deepagents/trajectory reads only what its caller gives it: the store's
  // root and the `since` date (its ADR 0005). It never finds a store in the
  // home folder or the environment, and never reads the clock.
  {
    basePath: import.meta.dirname,
    files: [trajectorySource],
    ignores: tests,
    plugins: { island },
    settings: { island: { libraries: [trajectorySource] } },
    rules: {
      'island/no-ambient-time': 'error',
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            '@deepagents/trajectory takes its store root from the caller (ADR 0005).',
        },
        {
          object: 'os',
          property: 'homedir',
          message:
            '@deepagents/trajectory takes its store root from the caller (ADR 0005).',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          // The package needs nothing from either module, so banning the
          // whole import also catches an aliased os.homedir or process.env.
          paths: ['node:os', 'os', 'node:process', 'process'].map((name) => ({
            name,
            message:
              '@deepagents/trajectory takes its store root from the caller (ADR 0005).',
          })),
        },
      ],
    },
  },
  // @deepagents/trajectory runs every applicable @zukhruf/eslint rule at error,
  // with no exceptions (owner 2026-12-18, #9279). The five raised rules stay
  // below error in @zukhruf/eslint's base until each repo redesigns its
  // findings (zukhruf eslint ADRs 0007, 0018, 0019, 0020). The presets of
  // every file (nx-project-json, tsconfig, markdown) are not scoped to one
  // project: zukhruf-eslint-overrides refuses that.
  {
    basePath: import.meta.dirname,
    files: ['packages/trajectory/**'],
    plugins: { zukhruf },
    extends: [
      'zukhruf/diagnostics',
      'zukhruf/env',
      'zukhruf/packaged-app',
      {
        files: typescript,
        rules: {
          'zukhruf/no-of-suffix': 'error',
          'zukhruf/no-static-method': 'error',
          'zukhruf/no-mssql': 'error',
          'zukhruf/no-tedious': 'error',
          'zukhruf/no-captured-assignment': 'error',
        },
      },
    ],
  },
  // Context's stream module is engine, which eve replaces, and stays in
  // @deepagents/context only until then (sessions ADR 0003). nx tags forbid a
  // whole project, and the gap packages need the rest of context, so the ban
  // names the symbols: every export of packages/context/src/lib/stream that
  // the index and browser barrels re-export.
  {
    basePath: import.meta.dirname,
    files: ['packages/{sessions,team,providers}/src/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: ['@deepagents/context', '@deepagents/context/browser'].map(
            (name) => ({
              name,
              importNames: [
                'collectStreamFailures',
                'ListStreamIdsOptions',
                'PersistStreamOptions',
                'PollingChangeSource',
                'PollingChangeSourceOptions',
                'PollingChangeSourceReads',
                'PollingTelemetryEvent',
                'PostgresNotifyChangeSource',
                'PostgresNotifyChangeSourceOptions',
                'PostgresStreamStore',
                'PostgresStreamStoreOptions',
                'SqliteStreamStore',
                'StreamChange',
                'StreamChangeSource',
                'StreamChunkData',
                'StreamData',
                'StreamFailure',
                'StreamManager',
                'StreamManagerOptions',
                'StreamPart',
                'StreamStatus',
                'StreamStore',
                'StreamUpdate',
                'StreamUpdater',
                'StreamUpdateResult',
                'StreamWatchTelemetryEvent',
              ],
              message:
                'The stream is engine; a gap package never imports it (sessions ADR 0003).',
            }),
          ),
        },
      ],
    },
  },
  // A Zukhruf app is loaded by import, so only this check keeps its layout:
  // one define* call per file, as the file's default export. A test builds
  // its declarations inline.
  {
    basePath: import.meta.dirname,
    files: ['demo/zukhruf-*/**/*.ts'],
    ignores: tests,
    rules: { '@nx/workspace-zukhruf-define-default-export': 'error' },
  },
);
