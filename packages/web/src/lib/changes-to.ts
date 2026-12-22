/** Only what differs from `stored`: sent alone, it cannot undo a change that somebody else made to another field (D-441). */
export function changesTo<T extends object>(stored: T, typed: Partial<T>): Partial<T> {
  return Object.fromEntries(Object.entries(typed).filter(([key, value]) => value !== stored[key as keyof T])) as Partial<T>;
}
