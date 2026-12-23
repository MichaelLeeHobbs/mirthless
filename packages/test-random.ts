const RUN = process.env['RANDOM_SEED'];

/** The seed of a run's first random message, another one in each run. The message after it has the next. */
export const FIRST_SEED = RUN === undefined ? Date.now() % 1_000_000_000 : Number(RUN);

/** Runs a check on what a seed made. A failure says how to make the same again. */
export function checkRandom(seed: number, made: string, check: () => void): void {
  try {
    check();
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
