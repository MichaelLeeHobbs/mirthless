const GIVEN = process.env['RANDOM_SEED'];

/** Of its own, because a loop from `NaN` runs no test and says that all is well. */
function givenSeed(text: string): number {
  if (!/^\d{1,10}$/.test(text)) throw new Error(`RANDOM_SEED is no whole number of up to ten digits: "${text}"`);
  return Number(text);
}

/** The seed of a run's first random message, another one in each run. The message after it has the next. */
export const FIRST_SEED = GIVEN === undefined ? Date.now() % 1_000_000_000 : givenSeed(GIVEN);

/** Runs a check on what a seed made. A failure says how to make the same again. */
export async function checkRandom(seed: number, made: string, check: () => void | Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    throw new Error(`RANDOM_SEED=${String(seed)} makes this again as the first message: ${JSON.stringify(made)}\n${(error as Error).message}`, { cause: error });
  }
}

export interface Dice {
  readonly below: (limit: number) => number;
  readonly pick: <T>(from: readonly T[]) => T;
  /** From none to `most` of them. */
  readonly some: <T>(most: number, make: () => T) => T[];
}

/** `random` gives numbers as `Math.random` does. */
export function dice(random: () => number): Dice {
  const below = (limit: number): number => Math.floor(random() * limit);
  return {
    below,
    pick: (from) => from[below(from.length)]!,
    some: (most, make) => Array.from({ length: below(most + 1) }, make),
  };
}
