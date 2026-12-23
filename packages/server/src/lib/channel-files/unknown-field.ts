import { isPlainObject } from '@galvanigraph/core-util';

/** Where `input` has a field that a schema left out of `parsed`, such as `steps[2].naem`, or null. */
export function firstUnknown(input: unknown, parsed: unknown): string | null {
  const pairs: Array<readonly [path: string, input: unknown, parsed: unknown]> = [['', input, parsed]];
  for (let pair = pairs.pop(); pair !== undefined; pair = pairs.pop()) {
    const [path, from, to] = pair;
    if (Array.isArray(from) && Array.isArray(to)) from.forEach((item, i) => pairs.push([`${path}[${String(i)}]`, item, to[i]]));
    if (!isPlainObject(from) || !isPlainObject(to)) continue;
    for (const [key, value] of Object.entries(from)) {
      const name = path === '' ? key : `${path}.${key}`;
      if (!Object.hasOwn(to, key)) return name;
      pairs.push([name, value, to[key]]);
    }
  }
  return null;
}
