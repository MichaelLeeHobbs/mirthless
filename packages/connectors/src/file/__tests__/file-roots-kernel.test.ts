// The check of the roots against what Linux itself does with a path, on random trees of links (D-564).

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { resolveWithinRoots } from '../file-roots.js';

const TREES = 150;
const NAMES = ['a', 'b', 'c'] as const;
const STEPS = [...NAMES, ...NAMES, '..', '..', 'none', 'none', '.'] as const;

let base: string;
beforeAll(async () => { base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'gg-kernel-'))); });
afterAll(async () => { await fs.rm(base, { recursive: true, force: true }); });

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

interface Tree {
  readonly root: string;
  readonly outside: string;
  /** The server's own directory, inside the root. */
  readonly own: string;
  readonly links: readonly string[];
}

async function grow(at: string, next: (below: number) => number): Promise<Tree> {
  const root = path.join(at, 'root');
  const outside = path.join(at, 'outside');
  const own = path.join(root, 'own');
  const folders = [root, path.join(root, 'a')];
  for (const folder of [...folders, own, outside]) await fs.mkdir(folder, { recursive: true });
  const links: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    const link = path.join(folders[next(folders.length)]!, NAMES[next(NAMES.length)]!);
    const steps = Array.from({ length: 1 + next(4) }, () => STEPS[next(STEPS.length)]!).join('/');
    const around = `none/../${NAMES[next(NAMES.length)]!}`;
    const to = [steps, steps, `${steps}/`, around, around, `${root}/${steps}`, `${outside}/${steps}`, outside, outside, own][next(10)]!;
    // Two may get the same name: the first keeps it.
    await fs.symlink(to, link).then(() => { links.push(`${link.slice(at.length)} -> ${to.replace(at, '')}`); }, () => undefined);
  }
  return { root, outside, own, links };
}

/** What a connector does with a path that was accepted: makes its folder, and the file or folder itself. */
async function make(real: string): Promise<void> {
  await fs.mkdir(path.dirname(real), { recursive: true }).catch(() => undefined);
  await fs.writeFile(real, '').catch(() => undefined);
  await fs.mkdir(real, { recursive: true }).catch(() => undefined);
}

const isUnder = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}/`);

/** What is wrong with the answer for this path, or null. */
async function fault(target: string, { root, outside, own }: Tree): Promise<string | null> {
  const isAllowed = (real: string): boolean => isUnder(real, root) && !isUnder(real, own);
  const before = await fs.realpath(target).catch(() => null);
  const real = await resolveWithinRoots(target, { allowed: [root], denied: [own] }).catch(() => null);
  if (real === null) return before !== null && isAllowed(before) ? `refused, and it is ${before}` : null;
  await make(real);
  const after = await fs.realpath(real).catch(() => null);
  if (after !== null && !isAllowed(after)) return `accepted as ${real}, and it is ${after}`;
  const left = [...await fs.readdir(outside), ...await fs.readdir(own)];
  return left.length > 0 ? `accepted as ${real}, which made ${left.join()} outside` : null;
}

describe.runIf(process.platform === 'linux')('resolveWithinRoots and the kernel', () => {
  it('agree on where a path leads, through any links', async () => {
    const next = numbers(564);
    const faults: unknown[] = [];
    for (let i = 0; i < TREES; i += 1) {
      const at = path.join(base, String(i));
      const tree = await grow(at, next);
      for (const steps of NAMES.flatMap((name) => [[name], [name, 'b'], ['a', name], ['a', name, 'f']])) {
        const wrong = await fault(path.join(tree.root, ...steps), tree);
        if (wrong !== null) faults.push({ path: steps.join('/'), wrong: wrong.replaceAll(at, ''), links: tree.links });
      }
    }
    expect(faults).toEqual([]);
  });
});
