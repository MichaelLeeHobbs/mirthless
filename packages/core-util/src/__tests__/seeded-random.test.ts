import { expect, it } from 'vitest';
import { seededRandom } from '../seeded-random.js';

it('gives the same numbers for the same seed, and others for another', () => {
  const numbers = (seed: number): number[] => Array.from({ length: 3 }, seededRandom(seed));

  expect(numbers(1)).toEqual(numbers(1));
  expect(numbers(2)).not.toEqual(numbers(1));
});

it('gives numbers from 0 to below 1, spread over all of them', () => {
  const counts = [0, 0, 0, 0];
  const random = seededRandom(1);
  for (let i = 0; i < 4_000; i++) {
    const index = Math.floor(random() * 4);
    counts[index]! += 1;
  }

  expect(counts).toHaveLength(4);
  for (const count of counts) expect(count).toBeGreaterThan(900);
});
