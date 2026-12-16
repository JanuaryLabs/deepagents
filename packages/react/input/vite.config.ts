/// <reference types="vitest" />
import babel from '@rolldown/plugin-babel';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../../node_modules/.vite/packages/react/input',
  plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
  oxc: { jsx: { development: false } },
  assetsInclude: ['**/*.css'],
  build: {
    outDir: './dist',
    emptyOutDir: false,
    reportCompressedSize: true,
    sourcemap: true,
    lib: {
      entry: {
        index: 'src/index.ts',
        browser: 'src/browser.ts',
      },
      name: '@deepagents/react-input',
      formats: ['es' as const],
    },
    rolldownOptions: {
      external: (id) =>
        id.startsWith('node:') ||
        !(
          id.startsWith('.') ||
          path.isAbsolute(id) ||
          id.startsWith('\0') ||
          id.includes(':')
        ),
      output: {
        assetFileNames: 'assets/[name][extname]',
      },
    },
  },
  test: {
    name: '@deepagents/react-input',
    watch: false,
    environment: 'happy-dom',
    // Built workspace packages have no source tsconfig and run directly in Node.
    server: { deps: { external: [/\/dist\//] } },
    pool: 'forks',
    execArgv: ['--no-experimental-webstorage'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    setupFiles: ['@testing-library/jest-dom/vitest'],
    reporters: ['default', 'junit'],
    outputFile: { junit: './test-results/junit.xml' },
    coverage: { reportsDirectory: './test-results' },
    attachmentsDir: './test-results/attachments',
    browser: { screenshotDirectory: './test-results/screenshots' },
  },
}));
