// Files are written only inside the roots, also when a name or a folder is a link (D-564).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { Result } from '@galvanigraph/core-util';
import type { ConnectorResponse } from '../../base.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import { PendingAssociations } from '../../dicom/pending-associations.js';
import { FileDispatcher } from '../file-dispatcher.js';
import { FileReceiver, FILE_POST_ACTION, FILE_SORT_BY } from '../file-receiver.js';
import type { FileRoots } from '../file-roots.js';
import { moveWithoutReplacing } from '../file-move.js';
import { folderWithinRoots, openWithinRoots } from '../file-write.js';
import { UNIT_WAIT } from '../../../../test-limits.js';

type Step = () => Promise<void>;

/** As on a file system without hard links. */
const links = vi.hoisted(() => ({ allowed: true }));
/** What happens on the disk just before, or just after, the next file is opened to write or folder is made. */
const meanwhile = vi.hoisted((): { beforeOpen: Step | null; afterOpen: Step | null; afterMkdir: Step | null } => ({ beforeOpen: null, afterOpen: null, afterMkdir: null }));
/** What the system says of the file that is open, when it is not asked. */
const system = vi.hoisted((): { openedAs: string | null } => ({ openedAs: null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const take = async (when: keyof typeof meanwhile): Promise<void> => {
    const step = meanwhile[when];
    meanwhile[when] = null;
    await step?.();
  };
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (!links.allowed) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
      return actual.link(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (typeof args[1] !== 'number') return actual.open(...args);
      await take('beforeOpen');
      const file = await actual.open(...args);
      await take('afterOpen');
      return file;
    },
    readlink: async (link: string) => (system.openedAs !== null && link.startsWith('/proc/self/fd/') ? system.openedAs : actual.readlink(link)),
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const made = await actual.mkdir(...args);
      await take('afterMkdir');
      return made;
    },
  };
});

const OUTSIDE = /outside FILE_CONNECTOR_ROOTS/;
/** Windows lets only some users make a link to a file. One to a folder, a junction, anybody may make. */
const onLinux = it.skipIf(process.platform === 'win32');

let base: string;
let root: string;
let outside: string;
let roots: FileRoots;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'gg-file-write-')));
  root = path.join(base, 'root');
  outside = path.join(base, 'outside');
  roots = { allowed: [root], denied: [] };
  await fs.mkdir(path.join(root, 'out'), { recursive: true });
  await fs.mkdir(outside);
});

afterEach(async () => {
  links.allowed = true;
  system.openedAs = null;
  Object.assign(meanwhile, { beforeOpen: null, afterOpen: null, afterMkdir: null });
  await fs.rm(base, { recursive: true, force: true });
});

type Way = Readonly<{ appendMode: boolean; tempFileEnabled: boolean }>;
const TEMP: Way = { appendMode: false, tempFileEnabled: true };
const IN_PLACE: Way = { appendMode: false, tempFileEnabled: false };
const APPEND: Way = { appendMode: true, tempFileEnabled: false };
const WAYS: ReadonlyArray<readonly [string, Way]> = [['through a temporary file', TEMP], ['in place', IN_PLACE], ['by an append', APPEND]];

async function send(way: Way, directory = path.join(root, 'out')): Promise<Result<ConnectorResponse>> {
  const destination = new FileDispatcher({ directory, outputPattern: 'a.txt', charset: 'utf-8', binary: false, roots, ...way }, makeMockLogger().logger);
  await destination.onStart();
  return destination.send({ channelId: 'c', messageId: 1, metaDataId: 1, content: 'SENT', dataType: 'RAW' }, AbortSignal.timeout(30_000));
}

const file = (...names: string[]): Promise<string> => fs.readFile(path.join(base, ...names), 'utf8');

/** `folder` leads outside from now on, and what was in it is in `folder.old`. */
async function swap(folder: string): Promise<void> {
  await fs.rename(folder, `${folder}.old`);
  await fs.symlink(outside, folder, 'junction');
}

describe.each(WAYS)('a File destination that writes %s', (_way, way) => {
  onLinux('refuses a name that is a link to a file outside the roots that does not exist', async () => {
    await fs.symlink(path.join(outside, 'made.txt'), path.join(root, 'out', 'a.txt'));

    expect((await send(way)).error?.message).toMatch(OUTSIDE);

    expect(await fs.readdir(outside)).toEqual([]);
    expect(await fs.readdir(path.join(root, 'out'))).toEqual(['a.txt']);
  });

  onLinux('writes to the file inside the roots that the name is a link to, whether it exists or not', async () => {
    await fs.symlink('../kept.txt', path.join(root, 'out', 'a.txt'));

    expect((await send(way)).ok).toBe(true);
    expect((await send(way)).ok).toBe(true);

    expect(await file('root', 'kept.txt')).toBe(way.appendMode ? 'SENTSENT' : 'SENT');
    expect(await fs.readlink(path.join(root, 'out', 'a.txt'))).toBe('../kept.txt');
  });

  it('refuses a folder that is a link to one outside the roots that does not exist', async () => {
    await fs.symlink(path.join(outside, 'made'), path.join(root, 'link'), 'junction');

    expect((await send(way, path.join(root, 'link'))).error?.message).toMatch(OUTSIDE);
    expect((await send(way, path.join(root, 'link', 'below'))).error?.message).toMatch(OUTSIDE);

    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('makes the folder inside the roots that a link leads to', async () => {
    await fs.symlink(path.join(root, 'made'), path.join(root, 'link'), 'junction');

    expect((await send(way, path.join(root, 'link', 'below'))).ok).toBe(true);

    expect(await file('root', 'made', 'below', 'a.txt')).toBe('SENT');
  });

  it('writes nothing once its folder is swapped for a link out of the roots as the file is opened', async () => {
    meanwhile.beforeOpen = () => swap(path.join(root, 'out'));

    expect((await send(way)).error?.message).toMatch(OUTSIDE);

    // Without the exclusive open an empty file can be left there (D-564).
    expect(await Promise.all((await fs.readdir(outside)).map((name) => file('outside', name)))).toEqual(way.tempFileEnabled ? [] : ['']);
  });

  it('replaces the text of a file it wrote before, and an append adds to it', async () => {
    await fs.writeFile(path.join(root, 'out', 'a.txt'), 'a longer text, from before. ');

    expect((await send(way)).ok).toBe(true);

    expect(await file('root', 'out', 'a.txt')).toBe(way.appendMode ? 'a longer text, from before. SENT' : 'SENT');
  });
});

describe('a file that is opened to write', () => {
  it.each(['append', 'replace'] as const)('leaves one outside the roots as it is when the folder is swapped (%s)', async (how) => {
    await fs.writeFile(path.join(outside, 'a.txt'), 'not ours');
    meanwhile.beforeOpen = () => swap(path.join(root, 'out'));

    await expect(openWithinRoots(path.join(root, 'out', 'a.txt'), how, roots)).rejects.toThrow(OUTSIDE);

    expect(await file('outside', 'a.txt')).toBe('not ours');
  });

  onLinux('is not one outside the roots when the name itself becomes a link', async () => {
    const target = path.join(root, 'out', 'a.txt');
    meanwhile.beforeOpen = () => fs.symlink(path.join(outside, 'made.txt'), target);

    await expect(openWithinRoots(target, 'replace', roots)).rejects.toThrow(OUTSIDE);

    expect(await fs.readdir(outside)).toEqual([]);
  });

  // Elsewhere the system does not say which file is open.
  it.runIf(process.platform === 'linux')('is known by itself and not by its path, which can be put back', async () => {
    const folder = path.join(root, 'out');
    meanwhile.beforeOpen = () => swap(folder);
    meanwhile.afterOpen = async () => {
      await fs.unlink(folder);
      await fs.rename(`${folder}.old`, folder);
    };

    await expect(openWithinRoots(path.join(folder, 'a.txt'), 'new', roots)).rejects.toThrow(OUTSIDE);
  });

  it.runIf(process.platform === 'linux')('is written where the system names its folder in another case, as a mount without case can', async () => {
    const target = path.join(root, 'out', 'a.txt');
    system.openedAs = target.toUpperCase();
    await (await openWithinRoots(target, 'new', roots)).close();
    expect(await fs.readdir(path.join(root, 'out'))).toEqual(['a.txt']);
  });

  it('is refused under the name the caller gives it', async () => {
    await expect(openWithinRoots(path.join(outside, '1.2.3.dcm'), 'new', roots, 'The image')).rejects.toThrow('The image is outside FILE_CONNECTOR_ROOTS');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('is a new one when that is asked for', async () => {
    const target = path.join(root, 'out', 'a.txt');
    await fs.writeFile(target, 'there');
    await expect(openWithinRoots(target, 'new', roots)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await file('root', 'out', 'a.txt')).toBe('there');
  });
});

describe('a folder to put files in', () => {
  onLinux('is not one outside the roots that a File source could move to, by a link through a name that does not exist', async () => {
    await fs.symlink(outside, path.join(root, 'link'));
    await fs.symlink('nothing/../link', path.join(root, 'archive'));
    await fs.writeFile(path.join(root, 'out', 'a.txt'), 'A');
    const { logger, errors } = makeMockLogger();
    const source = new FileReceiver({
      directory: path.join(root, 'out'), fileFilter: '*', pollingIntervalMs: 100, sortBy: FILE_SORT_BY.NAME, charset: 'utf-8', binary: false, ignoreDot: true,
      checkFileAge: false, fileAgeMs: 0, postAction: FILE_POST_ACTION.MOVE, moveToDirectory: path.join(root, 'archive'), roots,
    }, logger);
    source.setDispatcher(async () => ({ ok: true, value: { messageId: 1, status: 'PROCESSED' }, error: null }));
    expect((await source.onDeploy()).error?.message).toMatch(OUTSIDE);
    await source.onStart();
    await vi.waitFor(() => { expect(errors.map((e) => String(e.obj['errMsg'])).join()).toMatch(OUTSIDE); }, UNIT_WAIT);
    await source.onStop();

    expect(await fs.readdir(outside)).toEqual([]);
    expect(await file('root', 'out', 'a.txt')).toBe('A');
  });

  it('is refused when it is swapped for a link out of the roots as it is made', async () => {
    const folder = path.join(root, 'archive');
    meanwhile.afterMkdir = () => swap(folder);
    await expect(folderWithinRoots(folder, roots)).rejects.toThrow(OUTSIDE);
  });
});

describe('a move where there are no hard links', () => {
  it('leaves the file where it is when its new name is a link, whatever that leads to', async () => {
    links.allowed = false;
    await fs.writeFile(path.join(root, 'a.txt'), 'A');
    const to = path.join(root, 'out', 'a.txt');
    await fs.symlink(path.join(outside, 'made'), to, 'junction');

    await expect(moveWithoutReplacing(path.join(root, 'a.txt'), to)).rejects.toThrow(`"${to}" already exists`);

    expect(await file('root', 'a.txt')).toBe('A');
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

describe('the list of a DICOM association', () => {
  onLinux('is not written to a file outside the roots that it was swapped for', async () => {
    const pending = new PendingAssociations({ storageDir: root, roots, channelId: 'c1', logger: makeMockLogger().logger });
    const list = await pending.prepare('assoc-1');
    await fs.writeFile(path.join(outside, 'list'), 'not ours');
    await fs.symlink(path.join(outside, 'list'), list);

    await expect(pending.append(list, { associationId: 'assoc-1', callingAE: 'A', calledAE: 'B' }, path.join(root, '1.dcm'))).rejects.toThrow(OUTSIDE);

    expect(await file('outside', 'list')).toBe('not ours');
  });
});
