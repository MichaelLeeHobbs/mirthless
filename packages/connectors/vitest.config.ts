import { defineConfig } from 'vitest/config';
import { UNIT_LIMIT_MS, UNIT_WAIT_MS } from '../test-limits.js';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts'],
    passWithNoTests: true,
    testTimeout: UNIT_LIMIT_MS,
    // Vitest's own is one second, which three images took on a busy host (#736).
    expect: { poll: { timeout: UNIT_WAIT_MS } },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      // The integration lane (*.itest.ts and its support) is test code that this run never loads, and the fidelity folder test data.
      exclude: ['src/**/*.test.ts', 'src/**/*.itest.ts', 'src/__tests__/e2e/integration/**', 'src/__tests__/fidelity/**', 'src/index.ts'],
      // About 1 point under measured coverage; only ever raised, toward the 95% target (D-193).
      thresholds: { statements: 96, branches: 93, functions: 95, lines: 97 },
    },
  },
});
