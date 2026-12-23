import { defineConfig } from 'vitest/config';
import { UNIT_LIMIT_MS, UNIT_WAIT_MS } from '../test-limits.js';

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify('test'),
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.ts'],
    css: false,
    testTimeout: UNIT_LIMIT_MS,
    expect: { poll: { timeout: UNIT_WAIT_MS } },
    include: ['src/**/*.test.{ts,tsx}', 'test/**/*.test.ts'],
    passWithNoTests: true,
    coverage: {
      include: ['src/**/*.{ts,tsx}'],
      // About 1 point under measured coverage; only ever raised, toward the 95% target (D-193).
      thresholds: { statements: 77, branches: 76, functions: 71, lines: 79 },
    },
  },
});
