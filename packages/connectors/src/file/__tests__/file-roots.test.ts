// GHSA-r434-hwqg-cvcw

import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isMissing, resolveWithinRoots, NO_FILE_ROOTS, type FileRoots } from '../file-roots.js';

/** What `realpath` answers for a path, instead of asking the system. An error is for the first call only. */
const answers = vi.hoisted(() => new Map<string, string | Error>());
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    realpath: async (target: string) => {
      const answer = answers.get(target);
      if (!(answer instanceof Error)) return answer ?? actual.realpath(target);
      answers.delete(target);
      throw answer;
    },
  };
});

let base: string;
let allowed: string;
let outside: string;
let install: string;

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gg-file-roots-')));
  allowed = path.join(base, 'allowed');
  outside = path.join(base, 'outside');
  install = path.join(allowed, 'install');
  await fs.mkdir(path.join(allowed, 'inbound'), { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.mkdir(install, { recursive: true });
  await fs.writeFile(path.join(outside, 'secret.env'), 'JWT_SECRET=x');
  // A directory link inside the allowed root that points outside it. 'junction'
  // needs no privilege on Windows and is ignored elsewhere.
  await fs.symlink(outside, path.join(allowed, 'escape'), 'junction');
});

afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

function roots(overrides?: Partial<FileRoots>): FileRoots {
  return { allowed: [allowed], denied: [install], ...overrides };
}

describe('resolveWithinRoots', () => {
  it('returns the real path of a directory under an allowed root', async () => {
    expect(await resolveWithinRoots(path.join(allowed, 'inbound'), roots())).toBe(path.join(allowed, 'inbound'));
  });

  it('accepts the allowed root itself', async () => {
    expect(await resolveWithinRoots(allowed, roots())).toBe(allowed);
  });

  it('accepts a path that does not exist yet under an allowed root', async () => {
    const target = path.join(allowed, 'not', 'made', 'yet');
    expect(await resolveWithinRoots(target, roots())).toBe(target);
  });

  it('refuses a directory outside every allowed root', async () => {
    await expect(resolveWithinRoots(outside, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a path that climbs out of the root with ..', async () => {
    await expect(resolveWithinRoots(path.join(allowed, 'inbound', '..', '..', 'outside'), roots()))
      .rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a link inside the root that points outside it', async () => {
    await expect(resolveWithinRoots(path.join(allowed, 'escape'), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
    await expect(resolveWithinRoots(path.join(allowed, 'escape', 'secret.env'), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a link to a folder outside the root that does not exist, and accepts one to such a folder inside it', async () => {
    const out = path.join(allowed, 'to-missing-outside');
    const within = path.join(allowed, 'to-missing-inside');
    await fs.symlink(path.join(outside, 'missing'), out, 'junction');
    await fs.symlink(path.join(allowed, 'missing'), within, 'junction');
    await expect(resolveWithinRoots(out, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
    await expect(resolveWithinRoots(path.join(out, 'a.txt'), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
    expect(await resolveWithinRoots(path.join(within, 'a.txt'), roots())).toBe(path.join(allowed, 'missing', 'a.txt'));
  });

  it("refuses a link to what does not exist in the server's own directory", async () => {
    const link = path.join(allowed, 'to-missing-own');
    await fs.symlink(path.join(install, 'missing'), link, 'junction');
    await expect(resolveWithinRoots(link, roots())).rejects.toThrow(/server's own/);
  });

  it.skipIf(process.platform === 'win32')('takes the .. of a link after the links ahead of it, as the system does', async () => {
    // By its text it leads to allowed/missing.txt.
    await fs.symlink('escape/../missing.txt', path.join(allowed, 'by-escape'));
    await expect(resolveWithinRoots(path.join(allowed, 'by-escape'), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it.skipIf(process.platform === 'win32').each([
    ['a .. after a name that does not exist', 'nothing/../escape', /outside FILE_CONNECTOR_ROOTS/],
    ['two of them', 'nothing/more/../../escape/made', /outside FILE_CONNECTOR_ROOTS/],
    ['one that ends in a slash, to a link to what does not exist', 'to-nowhere/', /outside FILE_CONNECTOR_ROOTS/],
    ["a .. before a link to the server's own directory", 'nothing/../to-own', /server's own/],
  ])('checks where a link leads that has %s', async (_case, leads, refusal) => {
    const folder = await fs.mkdtemp(path.join(allowed, 'by-'));
    await fs.symlink(outside, path.join(folder, 'escape'));
    await fs.symlink(path.join(outside, 'missing'), path.join(folder, 'to-nowhere'));
    await fs.symlink(install, path.join(folder, 'to-own'));
    await fs.symlink(leads, path.join(folder, 'link'));
    await expect(resolveWithinRoots(path.join(folder, 'link'), roots())).rejects.toThrow(refusal);
    await expect(resolveWithinRoots(path.join(folder, 'link', 'below'), roots())).rejects.toThrow(refusal);
  });

  it.skipIf(process.platform === 'win32')('follows a chain of links to what does not exist', async () => {
    await fs.symlink('chain-2', path.join(allowed, 'chain-1'));
    await fs.symlink('inbound/chain-3', path.join(allowed, 'chain-2'));
    await fs.symlink('../missing.txt', path.join(allowed, 'inbound', 'chain-3'));
    expect(await resolveWithinRoots(path.join(allowed, 'chain-1'), roots())).toBe(path.join(allowed, 'missing.txt'));
  });

  it('refuses a denied directory even inside an allowed root', async () => {
    await expect(resolveWithinRoots(install, roots())).rejects.toThrow(/server's own/);
    await expect(resolveWithinRoots(path.join(install, '.env'), roots())).rejects.toThrow(/server's own/);
  });

  it('refuses /proc, /sys and /dev whatever the roots say', async () => {
    const everything = roots({ allowed: [path.parse(base).root], denied: [] });
    await expect(resolveWithinRoots(path.resolve('/proc/self/environ'), everything)).rejects.toThrow(/server's own/);
    await expect(resolveWithinRoots(path.resolve('/sys/kernel'), everything)).rejects.toThrow(/server's own/);
    await expect(resolveWithinRoots(path.resolve('/dev/stdin'), everything)).rejects.toThrow(/server's own/);
  });

  it('refuses every path when no roots are configured', async () => {
    await expect(resolveWithinRoots(path.join(allowed, 'inbound'), NO_FILE_ROOTS)).rejects.toThrow(/FILE_CONNECTOR_ROOTS is not set/);
  });

  it('does not treat a sibling whose name starts with the root as inside it', async () => {
    const sibling = `${allowed}-sibling`;
    await expect(resolveWithinRoots(sibling, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a relative path', async () => {
    await expect(resolveWithinRoots('inbound', roots())).rejects.toThrow('File connector path "inbound" must be absolute');
  });
});

describe('resolveWithinRoots for a folder that is being deleted', () => {
  // What Windows gives for one, seen in #784.
  const deleted = (): string => path.join(path.parse(base).root, '$Extend', '$Deleted', '001D00000004A5D32F9A4B77');
  const GONE = /is gone \(ENOENT\)/;

  afterEach(() => {
    answers.clear();
    vi.unstubAllGlobals();
  });

  function on(platform: NodeJS.Platform): void {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  }

  it('refuses it as gone, and not as outside the roots', async () => {
    on('win32');
    const target = path.join(allowed, 'inbound');
    answers.set(target, deleted());
    await expect(resolveWithinRoots(target, roots())).rejects.toThrow(`File connector path "${target}" is gone (ENOENT)`);
  });

  it('refuses a path in it as gone', async () => {
    on('win32');
    answers.set(path.join(allowed, 'inbound'), deleted());
    await expect(resolveWithinRoots(path.join(allowed, 'inbound', 'not-there.txt'), roots())).rejects.toThrow(GONE);
  });

  it('refuses it as gone when the root itself is being deleted', async () => {
    on('win32');
    const target = path.join(allowed, 'inbound');
    answers.set(target, deleted());
    answers.set(allowed, `${deleted()}0`);
    await expect(resolveWithinRoots(target, roots())).rejects.toThrow(GONE);
  });

  it('gives no ENOENT code, which callers take as "nothing to do"', async () => {
    on('win32');
    answers.set(path.join(allowed, 'inbound'), deleted());
    const refusal: unknown = await resolveWithinRoots(path.join(allowed, 'inbound'), roots()).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(Error);
    expect(isMissing(refusal)).toBe(false);
  });

  it('refuses one that was outside the roots as outside', async () => {
    on('win32');
    answers.set(outside, deleted());
    await expect(resolveWithinRoots(outside, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses one behind a link that leaves the root as outside', async () => {
    on('win32');
    const target = path.join(allowed, 'escape', 'sub');
    answers.set(target, deleted());
    await expect(resolveWithinRoots(target, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a link whose folder outside the root is being deleted as outside', async () => {
    on('win32');
    answers.set(path.join(allowed, 'escape'), deleted());
    await expect(resolveWithinRoots(path.join(allowed, 'escape'), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
    await expect(resolveWithinRoots(path.join(allowed, 'escape', 'a.txt'), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a link as gone whose folder inside the root is being deleted', async () => {
    on('win32');
    const link = path.join(allowed, 'to-inbound');
    await fs.symlink(path.join(allowed, 'inbound'), link, 'junction');
    answers.set(link, deleted());
    answers.set(path.join(allowed, 'inbound'), deleted());
    await expect(resolveWithinRoots(link, roots())).rejects.toThrow(GONE);
  });

  it("refuses the server's own directory as such while it is being deleted", async () => {
    on('win32');
    answers.set(install, deleted());
    await expect(resolveWithinRoots(install, roots())).rejects.toThrow(/server's own/);
  });

  it("refuses one in the server's own directory as the server's own", async () => {
    on('win32');
    const target = path.join(install, 'logs');
    answers.set(target, deleted());
    await expect(resolveWithinRoots(target, roots())).rejects.toThrow(/server's own/);
  });

  it('refuses a path that was asked for in the folder of deleted files as outside', async () => {
    on('win32');
    const volume = path.parse(base).root;
    for (const dir of [deleted(), path.dirname(deleted()), path.join(volume, '$Extend')]) answers.set(dir, dir);
    await expect(resolveWithinRoots(deleted(), roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  describe('that goes away while its path is read, for which Windows answers EBADF', () => {
    const badHandle = (): Error => Object.assign(new Error('EBADF: bad file descriptor, realpath'), { code: 'EBADF' });

    it('looks again, and finds what is there now', async () => {
      on('win32');
      const target = path.join(allowed, 'inbound');
      answers.set(target, badHandle());
      expect(await resolveWithinRoots(target, roots())).toBe(target);
    });

    it('takes one that is gone by then as a path that does not exist yet', async () => {
      on('win32');
      const target = path.join(allowed, 'gone');
      answers.set(target, badHandle());
      expect(await resolveWithinRoots(target, roots())).toBe(target);
    });

    it('refuses one outside the roots as outside', async () => {
      on('win32');
      answers.set(outside, badHandle());
      await expect(resolveWithinRoots(outside, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
    });

    it('fails with it on another system', async () => {
      on('linux');
      answers.set(outside, badHandle());
      await expect(resolveWithinRoots(outside, roots())).rejects.toThrow(/EBADF/);
    });
  });

  it('refuses a drive whose own folder is being deleted as outside', async () => {
    on('win32');
    const volume = path.parse(base).root;
    answers.set(volume, deleted());
    await expect(resolveWithinRoots(volume, roots({ denied: [] }))).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses such a path as outside on another system, where it is a folder like any other', async () => {
    on('linux');
    const target = path.join(allowed, 'inbound');
    answers.set(target, deleted());
    await expect(resolveWithinRoots(target, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });

  it('refuses a folder of that name elsewhere than at the top of a volume as outside', async () => {
    on('win32');
    const target = path.join(allowed, 'inbound');
    answers.set(target, path.join(outside, '$Extend', '$Deleted', 'x'));
    await expect(resolveWithinRoots(target, roots())).rejects.toThrow(/outside FILE_CONNECTOR_ROOTS/);
  });
});
