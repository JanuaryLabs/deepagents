/// <reference types="vitest" />
import path from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../../node_modules/.vite/packages/react/formatters',
  build: {
    outDir: './dist',
    emptyOutDir: false,
    reportCompressedSize: true,
    sourcemap: true,
    lib: {
      entry: 'src/index.ts',
      name: '@deepagents/react-formatters',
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
    },
  },
  test: {
    name: '@deepagents/react-formatters',
    watch: false,
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    reporters: ['default', 'junit'],
    outputFile: { junit: './test-results/junit.xml' },
    coverage: { reportsDirectory: './test-results' },
    attachmentsDir: './test-results/attachments',
    browser: { screenshotDirectory: './test-results/screenshots' },
  },
}));
