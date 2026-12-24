/// <reference types="vitest" />
import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vite';
import { configDefaults } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../../node_modules/.vite/packages/react-genai',
  plugins: [
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    tailwindcss(),
  ],
  oxc: { jsx: { development: false } },
  assetsInclude: ['**/*.css'],
  build: {
    outDir: './dist',
    emptyOutDir: false,
    reportCompressedSize: true,
    sourcemap: true,
    lib: {
      entry: 'src/index.ts',
      name: '@deepagents/react-genai',
      fileName: 'index',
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
    name: '@deepagents/react-genai',
    watch: false,
    environment: 'happy-dom',
    // Built workspace packages have no source tsconfig and run directly in Node.
    server: { deps: { external: [/\/dist\//] } },
    pool: 'forks',
    maxWorkers: 2,
    execArgv: ['--no-experimental-webstorage'],
    setupFiles: ['@testing-library/jest-dom/vitest'],
    include: ['src/**/*.{test,spec}.{ts,tsx}', 'test/**/*.test.{ts,tsx}'],
    exclude: [
      ...configDefaults.exclude,
      'src/**/*.browser.{test,spec}.{ts,tsx}',
    ],
    reporters: ['default', 'junit'],
    outputFile: { junit: './test-results/junit.xml' },
    coverage: { reportsDirectory: './test-results' },
    attachmentsDir: './test-results/attachments',
    browser: { screenshotDirectory: './test-results/screenshots' },
  },
}));
