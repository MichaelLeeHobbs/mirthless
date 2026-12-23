import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    passWithNoTests: true,
    // For a test that hangs. None relies on failing sooner (D-540).
    testTimeout: 120_000,
    // Vitest's own is one second, which three images took on a busy host (#736).
    expect: { poll: { timeout: 30_000 } },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      // The integration lane (*.itest.ts and its support) is test code that this run never loads.
      exclude: ['src/**/*.test.ts', 'src/**/*.itest.ts', 'src/__tests__/e2e/integration/**', 'src/index.ts'],
      // About 1 point under measured coverage; only ever raised, toward the 95% target (D-193).
      thresholds: { statements: 95, branches: 92, functions: 94, lines: 97 },
    },
  },
});
