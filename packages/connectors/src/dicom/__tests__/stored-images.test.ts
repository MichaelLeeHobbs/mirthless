// The images of a channel, as the server finds them once their messages are deleted (D-559).

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exists } from '../../__fixtures__/exists.js';
import { LISTENER_CHANNEL } from '../../__fixtures__/stored-image.js';
import { actOnImage, type ImageSettings } from '../image-action.js';
import { imageFileName } from '../image-name.js';
import { forgetWaitingAssociations, storedImages, type WantedImages } from '../stored-images.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, stat: vi.fn(original.stat) };
});

const PURGED = new Date('2026-01-02T00:00:00Z');
const BEFORE = new Date('2026-01-01T00:00:00Z');
const AFTER = new Date('2026-01-03T00:00:00Z');

let root: string;
let settings: ImageSettings;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-stored-')));
  const storageDir = path.join(root, 'images');
  await fs.mkdir(storageDir);
  settings = { channelId: LISTENER_CHANNEL, storageDir, postAction: 'DELETE', moveToDirectory: '', roots: { allowed: [root], denied: [] } };
});

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

interface Stored { readonly id?: string; readonly channelId?: string; readonly keep?: boolean; readonly written?: Date }

async function image({ id = randomUUID(), channelId = LISTENER_CHANNEL, keep = false, written }: Stored = {}): Promise<{ readonly id: string; readonly file: string }> {
  const file = path.join(settings.storageDir, imageFileName({ uid: '1.2.3', channelId, correlationId: id, keep }));
  await fs.writeFile(file, 'DICM');
  if (written) await fs.utimes(file, written, written);
  return { id, file };
}

async function waitingList(id: string, written = BEFORE): Promise<string> {
  const list = path.join(settings.storageDir, '.galvanigraph-pending', LISTENER_CHANNEL, `assoc-${id}.jsonl`);
  await fs.mkdir(path.dirname(list), { recursive: true });
  await fs.writeFile(list, '');
  await fs.utimes(list, written, written);
  return list;
}

async function found(wanted: WantedImages): Promise<{ readonly files: readonly string[]; readonly batches: number }> {
  const files: string[] = [];
  let batches = 0;
  for await (const batch of storedImages(settings, wanted)) {
    batches += 1;
    files.push(...[...batch.values()].flat());
  }
  return { files: files.sort(), batches };
}

const of = (...ids: readonly string[]): WantedImages => ({ correlationIds: new Set(ids) });

describe('the images of deleted messages', () => {
  it('are every image with the correlation id of one of them', async () => {
    const first = await image();
    const second = await image({ id: first.id });
    await image();

    expect((await found(of(first.id))).files).toEqual([first.file, second.file].sort());
  });

  it('leave out an image of another channel, one stored to stay and one that a waiting association names', async () => {
    const theirs = await image({ channelId: randomUUID() });
    const kept = await image({ keep: true });
    const waiting = await image();
    await waitingList(waiting.id);

    expect((await found(of(theirs.id, kept.id, waiting.id))).files).toEqual([]);
  });

  it('leave out an image of a channel whose id starts or ends like this one', async () => {
    const alike = await image({ channelId: `${LISTENER_CHANNEL.slice(0, -1)}7` });
    const ending = await image({ channelId: `d${LISTENER_CHANNEL.slice(1)}` });

    expect((await found(of(alike.id, ending.id))).files).toEqual([]);
  });

  it('come some messages at a time, and those of one message together', async () => {
    const [first, second] = [await image(), await image()];
    await Promise.all(Array.from({ length: 501 }, (_, i) => image({ id: i % 2 === 0 ? first.id : second.id })));
    const others = await Promise.all(Array.from({ length: 300 }, () => image()));

    expect(await found(of(first.id))).toMatchObject({ batches: 1, files: expect.objectContaining({ length: 252 }) });
    expect(await found(of(first.id, second.id, ...others.map(({ id }) => id)))).toMatchObject({ batches: 2, files: expect.objectContaining({ length: 803 }) });
  });

  it('are not said to be gone when the folder is, and the error names no image', async () => {
    const { id } = await image();
    await fs.rm(settings.storageDir, { recursive: true });

    await expect(found(of(id))).rejects.toThrow('scandir failed: ENOENT');
  });

  it('are not looked for outside FILE_CONNECTOR_ROOTS', async () => {
    settings = { ...settings, roots: { allowed: [path.join(root, 'elsewhere')], denied: [] } };

    await expect(found(of(randomUUID()))).rejects.toThrow('outside FILE_CONNECTOR_ROOTS');
  });
});

describe('the images of a purged channel', () => {
  it('are all that were written before the purge, those of a waiting association too', async () => {
    const old = await image({ written: BEFORE });
    const waiting = await image({ written: BEFORE });
    await waitingList(waiting.id);
    await image({ written: AFTER });
    await image({ written: BEFORE, keep: true });
    await image({ written: BEFORE, channelId: randomUUID() });

    expect((await found({ correlationIds: new Set(), writtenBefore: PURGED })).files).toEqual([old.file, waiting.file].sort());
  });

  it('are not passed over when one cannot be looked at', async () => {
    await image({ written: BEFORE });
    const failure = Object.assign(new Error('EIO: i/o error, stat'), { code: 'EIO', syscall: 'stat' });

    vi.mocked(fs.stat).mockRejectedValueOnce(failure);
    await expect(found({ correlationIds: new Set(), writtenBefore: PURGED })).rejects.toThrow('EIO');

    await waitingList(randomUUID());
    // The first look only sorts the lists.
    vi.mocked(fs.stat).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
    await expect(forgetWaitingAssociations(settings, PURGED)).rejects.toThrow('EIO');
  });

  it('take the waiting associations from before the purge with them, and no later one', async () => {
    const old = await waitingList(randomUUID());
    const later = await waitingList(randomUUID(), AFTER);

    expect(await forgetWaitingAssociations(settings, PURGED)).toBe(1);
    expect(await exists(old)).toBe(false);
    expect(await exists(later)).toBe(true);
  });
});

describe('the image of a deleted message', () => {
  it.each(['DELETE', 'WITH_MESSAGE'] as const)('is deleted with postAction %s', async (postAction) => {
    const { file } = await image();

    expect(await actOnImage(file, { ...settings, postAction })).toBeNull();
    expect(await exists(file)).toBe(false);
  });

  it('is moved, and never deleted, with postAction MOVE', async () => {
    const { file } = await image();
    const moveToDirectory = path.join(root, 'moved');

    expect(await actOnImage(file, { ...settings, postAction: 'MOVE', moveToDirectory })).toBeNull();
    expect(await fs.readdir(moveToDirectory)).toEqual([path.basename(file)]);
  });

  it('is not touched with postAction NONE, whoever asks', async () => {
    const { file } = await image();

    expect((await actOnImage(file, { ...settings, postAction: 'NONE' }))?.message).toBe('The channel keeps its DICOM images');
    expect(await exists(file)).toBe(true);
  });
});
