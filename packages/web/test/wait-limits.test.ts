import { getConfig } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { UNIT_WAIT_MS } from '../../test-limits.js';

describe('the wait of a component test (#786)', () => {
  it('is the shared one, and ends before the test does, so that a miss says what it waited for', ({ task }) => {
    expect(getConfig().asyncUtilTimeout).toBe(UNIT_WAIT_MS);
    expect(UNIT_WAIT_MS).toBeLessThan(task.timeout);
  });
});
