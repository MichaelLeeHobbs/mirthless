import { defineConfig } from 'vitest/config';
import { UNIT_LIMIT_MS, UNIT_WAIT_MS } from '../test-limits.js';

/** What a script sees, may do and leaves. Each runs a second time with its scripts in processes. */
const SCRIPT_SUITES = [
  'bridge-functions', 'bridge-io-functions', 'destination-targets', 'field-steps', 'map-shortcuts', 'message-builder-step', 'sandbox-async-isolation',
  'sandbox-boundary', 'sandbox-declarations-runtime', 'sandbox-executor', 'script-helpers', 'script-helpers-page', 'script-input', 'values-without-json',
].map((name) => `src/sandbox/__tests__/${name}.test.ts`);

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    passWithNoTests: true,
    projects: [
      { extends: true, test: { name: 'engine', include: ['src/**/*.test.ts'] } },
      {
        extends: true,
        test: {
          name: 'scripts in processes',
          include: [...SCRIPT_SUITES, 'src/pipeline/__tests__/{channel-scripts,later-response,map-continuity,map-values,outbound-template,script-log}.test.ts', 'src/runtime/__tests__/shared-maps.test.ts'],
          setupFiles: ['src/sandbox/__tests__/support/scripts-in-processes.ts'],
        },
      },
    ],
    // Longer than every limit the code under test sets itself, worker starts included, so that a
    // test on a loaded machine sees the code's answer (D-373). Tests about a limit set a short one.
    testTimeout: UNIT_LIMIT_MS,
    expect: { poll: { timeout: UNIT_WAIT_MS } },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**/*.ts'],
      // V8 coverage does not collect what runs only in a worker thread or another process.
      // The tests of script-test-isolated, script-type-checker and process-sandbox-executor run them.
      exclude: ['src/**/*.test.ts', 'src/**/__tests__/support/**', 'src/index.ts', 'src/sandbox/script-test-worker.ts', 'src/sandbox/script-type-worker.ts', 'src/sandbox/script-process.ts', 'src/sandbox/script-guard.ts'],
      // About 1 point under measured coverage; only ever raised, toward the 95% target (D-193).
      thresholds: { statements: 96, branches: 92, functions: 97, lines: 97 },
    },
  },
});
