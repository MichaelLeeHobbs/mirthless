// What a DICOM Listener does when another program has a stored image open, as Windows answers it (#709).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { InputLookup, MessageDispatcher } from '../../base.js';
import { exists } from '../../__fixtures__/exists.js';
import { everyInput, LISTENER_CHANNEL } from '../../__fixtures__/stored-image.js';
import { DicomReceiver, type DcmtkFileData, type DcmtkReceiver, type DicomReceiverConfig } from '../dicom-receiver.js';
import { imageFileName } from '../image-name.js';

type Operation = 'unlink' | 'rename' | 'rm';

/**
 * Each operation on an image fails with the next of its codes, until there is none left. While
 * `deleting` is set, an image has the path that Windows gives a file on its way out.
 */
const inUse = vi.hoisted((): { codes: string[]; tries: number; deleting: boolean; afterTry: (file: string) => Promise<void> } => ({ codes: [], tries: 0, deleting: false, afterTry: async () => undefined }));
vi.mock('node:fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('node:fs/promises')>();
  const wrap = (syscall: Operation) => async (target: string, ...rest: unknown[]): Promise<unknown> => {
    if (target.endsWith('.dcm')) {
      inUse.tries += 1;
      const code = inUse.codes.shift();
      if (code !== undefined) {
        await inUse.afterTry(target);
        throw Object.assign(new Error(`${code}: ${syscall} '${target}'`), { code, syscall, path: target });
      }
    }
    return (actual[syscall] as (path: string, ...args: unknown[]) => Promise<unknown>)(target, ...rest);
  };
  const realpath = async (target: string): Promise<string> => (inUse.deleting && target.endsWith('.dcm') ? path.resolve('/$Extend/$Deleted/0001') : actual.realpath(target));
  return { ...actual, realpath, unlink: wrap('unlink'), rename: wrap('rename'), rm: wrap('rm') };
});

let dir: string;
let image: string;
/** What the listeners said of their health, but for that they work. */
let failures: string[];
/** How many lookups were answered. */
let lookups: number;

beforeEach(async () => {
  inUse.codes = [];
  inUse.tries = 0;
  inUse.deleting = false;
  inUse.afterTry = async (): Promise<void> => undefined;
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-in-use-')));
  image = path.join(dir, imageFileName({ uid: '1.2.3', channelId: LISTENER_CHANNEL, correlationId: '0a0b0c0d-0000-4000-8000-000000000001', keep: false }));
  failures = [];
  lookups = 0;
  await fs.writeFile(image, 'DICM');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

interface Listening {
  readonly receiver: DicomReceiver;
  readonly take: () => Promise<void>;
}

/** Its first pass over the directory finds the image. */
async function listen(dispatcher: MessageDispatcher, overrides?: Partial<DicomReceiverConfig>, lookup: InputLookup = everyInput()): Promise<Listening> {
  let onFile: (data: DcmtkFileData) => Promise<void> = async () => undefined;
  const scp: DcmtkReceiver = {
    onFileReceived: (listener) => { onFile = listener; },
    onAssociationComplete: () => undefined,
    onEvent: () => undefined,
    start: async () => ({ ok: true, value: undefined, error: null }),
    stop: async () => undefined,
    halt: async () => undefined,
  };
  const receiver = new DicomReceiver({
    port: 4242, storageDir: dir, aeTitle: 'GALVANIGRAPH', connectionTimeoutMs: 10_000, maxInstanceBytes: 1_000_000,
    dispatchMode: 'PER_FILE', postAction: 'DELETE', moveToDirectory: '', channelId: LISTENER_CHANNEL,
    roots: { allowed: [dir], denied: [] }, ...overrides,
  }, () => ({ ok: true, value: scp, error: null }));
  receiver.setDispatcher(dispatcher);
  receiver.setHealthHandler((failure) => { if (failure !== null) failures.push(failure.message); });
  receiver.setInputLookup(async (ids) => {
    lookups += 1;
    return lookup(ids);
  });
  expect((await receiver.onStart()).ok).toBe(true);
  return {
    receiver,
    take: () => onFile({
      filePath: image, associationId: 'assoc-1', associationDir: dir, callingAE: 'SCANNER', calledAE: 'GALVANIGRAPH',
      source: '127.0.0.1:4242', instance: { dataset: {} },
    }),
  };
}

const waitFor = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, 15_000);

const processed: MessageDispatcher = async () => ({ ok: true, value: { messageId: 1, status: 'PROCESSED' }, error: null });

describe('a DICOM Listener whose stored image is in use', () => {
  it.each(['EBUSY', 'EPERM'])('deletes it once the program lets go (%s)', async (code) => {
    inUse.codes = [code, code];

    await listen(processed);

    await waitFor(async () => { expect(await exists(image)).toBe(false); });
    expect(inUse.tries).toBe(3);
  });

  it('moves it once the program lets go', async () => {
    inUse.codes = ['EBUSY', 'EPERM'];
    const moved = path.join(dir, 'moved');

    await listen(processed, { postAction: 'MOVE', moveToDirectory: moved });

    await waitFor(async () => { expect(await exists(image)).toBe(false); });
    expect(await fs.readFile(path.join(moved, path.basename(image)), 'utf8')).toBe('DICM');
  });

  it.each([
    ['gives up after a while', 'EBUSY', 6],
    ['does not try again after another failure', 'EIO', 1],
  ])('%s, keeps it and reports it for an alert', async (_case, code, tries) => {
    inUse.codes = Array.from({ length: 100 }, () => code);

    await listen(processed);

    await waitFor(() => { expect(failures).toEqual([expect.stringContaining(`unlink failed: ${code}`)]); });
    expect(await exists(image)).toBe(true);
    expect(inUse.tries).toBe(tries);
  });

  it('has nothing left to do when the image is gone at the next try', async () => {
    inUse.codes = ['EPERM'];
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    inUse.afterTry = (file): Promise<void> => actual.unlink(file);

    const { receiver } = await listen(processed);

    await waitFor(() => { expect(inUse.tries).toBe(2); });
    await receiver.onStop();
    expect(failures).toEqual([]);
  });

  describe('that a pass and the end of a run finish at the same time (#742)', () => {
    /** The first delete is under way until the answer is called. */
    function holdFirstDelete(code: string): () => void {
      let letGo = (): void => undefined;
      const held = new Promise<void>((resolve) => { letGo = resolve; });
      inUse.codes = [code];
      inUse.afterTry = async (): Promise<void> => {
        inUse.deleting = true;
        await held;
      };
      return letGo;
    }

    /** The second has been told that the image is done with, and has gone on from there. */
    async function secondIsAtIt(): Promise<void> {
      await waitFor(() => { expect(lookups).toBe(2); });
      // Between the answer and the delete it waits for nothing but promises.
      await new Promise((resolve) => { setImmediate(resolve); });
    }

    it.each(['the same listener', 'the listener of a redeploy'])('raises no alert for an image that is being deleted (%s)', async (second) => {
      const letGo = holdFirstDelete('EPERM');
      const { receiver, take } = await listen(processed);
      await waitFor(() => { expect(inUse.deleting).toBe(true); });
      if (second === 'the same listener') await take();
      else await listen(processed);
      await secondIsAtIt();

      letGo();
      await receiver.onStop();

      expect(await exists(image)).toBe(false);
      expect(inUse.tries).toBe(2);
      expect(failures).toEqual([]);
    });

    it('raises the alert when the image is left behind', async () => {
      const letGo = holdFirstDelete('EIO');
      const { take } = await listen(processed);
      await waitFor(() => { expect(inUse.deleting).toBe(true); });
      await take();
      await secondIsAtIt();

      letGo();

      await waitFor(() => { expect(failures).toEqual([expect.stringContaining('unlink failed: EIO')]); });
      expect(inUse.tries).toBe(1);
      expect(await exists(image)).toBe(true);
    });
  });

  it('is not stopped before the image is deleted', async () => {
    inUse.codes = ['EBUSY', 'EBUSY'];
    const { receiver } = await listen(processed);
    await waitFor(() => { expect(inUse.tries).toBeGreaterThan(0); });

    expect((await receiver.onStop()).ok).toBe(true);

    expect(await exists(image)).toBe(false);
  });

  it('removes an image whose message was not stored', async () => {
    inUse.codes = ['EBUSY'];
    const { take } = await listen(async () => { throw new Error('the store is down'); }, {}, everyInput(null));

    await expect(take()).rejects.toThrow('the store is down');

    expect(await exists(image)).toBe(false);
  });
});
