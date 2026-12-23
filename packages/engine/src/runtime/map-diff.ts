// Only the keys that changed in a copy of a map are written back: writing the whole copy would
// overwrite keys that changed in the map meanwhile, and keep the ones the copy no longer has.

export interface MapChanges {
  readonly set: ReadonlyArray<readonly [string, unknown]>;
  readonly removed: ReadonlyArray<string>;
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function diffMap(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): MapChanges {
  const set: Array<readonly [string, unknown]> = [];
  const removed: string[] = [];
  for (const [key, value] of Object.entries(after)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(before, key) || !sameValue(before[key], value)) set.push([key, value]);
  }
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key) || after[key] === undefined) removed.push(key);
  }
  return { set, removed };
}

export function makeChanges(map: Record<string, unknown>, { set, removed }: MapChanges): void {
  for (const [key, value] of set) map[key] = value;
  for (const key of removed) delete map[key];
}

export function applyMapChanges(
  map: Record<string, unknown>,
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): void {
  makeChanges(map, diffMap(before, after));
}
