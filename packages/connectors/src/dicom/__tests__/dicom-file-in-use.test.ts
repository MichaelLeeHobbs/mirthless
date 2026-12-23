// What a DICOM Listener does when another program has a stored image open, as Windows answers it (#709).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { MessageDispatcher } from '../../base.js';
import { exists } from '../../__fixtures__/exists.js';
import { DicomReceiver, type DcmtkFileData, type DcmtkReceiver, type DicomReceiverConfig } from '../dicom-receiver.js';

type Operation = 'unlink' | 'rename' | 'rm';

/**
 * Each operation on an image fails with the next of its codes, until there is none left. While
 * `deleting` is set, an image has the path that Windows gives a file on its way out.
 */
const inUse = vi.hoisted((): { codes: string[]; tries: number; deleting: boolean; noLinks: boolean; afterTry: (file: string) => Promise<void> } => ({ codes: [], tries: 0, deleting: false, noLinks: false, afterTry: async () => undefined }));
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
  const link = async (from: string, to: string): Promise<void> => {
    if (inUse.noLinks) throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
    await actual.link(from, to);
  };
  return { ...actual, realpath, link, unlink: wrap('unlink'), rename: wrap('rename'), rm: wrap('rm') };
});

let dir: string;
let image: string;

beforeEach(async () => {
  inUse.codes = [];
  inUse.tries = 0;
  inUse.deleting = false;
  inUse.noLinks = false;
  inUse.afterTry = async (): Promise<void> => undefined;
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-in-use-')));
  image = path.join(dir, 'a.dcm');
  await fs.writeFile(image, 'DICM');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

interface Listening {
  readonly receiver: DicomReceiver;
  readonly take: () => Promise<void>;
}

async function listen(dispatcher: MessageDispatcher, overrides?: Partial<DicomReceiverConfig>): Promise<Listening> {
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
    dispatchMode: 'PER_FILE', postAction: 'DELETE', moveToDirectory: '', channelId: 'channel-1',
    roots: { allowed: [dir], denied: [] }, ...overrides,
  }, () => ({ ok: true, value: scp, error: null }));
  receiver.setDispatcher(dispatcher);
  expect((await receiver.onStart()).ok).toBe(true);
  return {
    receiver,
    take: () => onFile({
      filePath: image, associationId: 'assoc-1', associationDir: dir, callingAE: 'SCANNER', calledAE: 'GALVANIGRAPH',
      source: '127.0.0.1:4242', instance: { dataset: {} },
    }),
  };
}

const processed: MessageDispatcher = async () => ({ ok: true, value: { messageId: 1, status: 'PROCESSED' }, error: null });

describe('a DICOM Listener whose stored image is in use', () => {
  it.each(['EBUSY', 'EPERM'])('deletes it once the program lets go (%s)', async (code) => {
    inUse.codes = [code, code];
    const { receiver } = await listen(processed);

    await receiver.onMessageDelivered(image, 1);

    expect(await exists(image)).toBe(false);
  });

  it('moves it once the program lets go', async () => {
    inUse.codes = ['EBUSY', 'EPERM'];
    const moved = path.join(dir, 'moved');
    const { receiver } = await listen(processed, { postAction: 'MOVE', moveToDirectory: moved });

    await receiver.onMessageDelivered(image, 1);

    expect(await exists(image)).toBe(false);
    expect(await fs.readFile(path.join(moved, 'a.dcm'), 'utf8')).toBe('DICM');
  });

  it('moves two copies in one message, and replaces none, on a file system without hard links (#741)', async () => {
    inUse.noLinks = true;
    const moved = path.join(dir, 'moved');
    const files = [path.join(dir, '1.2.3.dcm'), path.join(dir, '1.2.3_2.dcm')];
    await fs.mkdir(moved);
    await fs.writeFile(path.join(moved, '1.2.3.dcm'), 'first');
    await fs.writeFile(files[0]!, 'second');
    await fs.writeFile(files[1]!, 'third');
    const { receiver } = await listen(processed, { postAction: 'MOVE', moveToDirectory: moved });

    await receiver.onMessageDelivered(JSON.stringify(files), 1);

    expect((await fs.readdir(moved)).sort()).toEqual(['1.2.3.dcm', '1.2.3_2.dcm', '1.2.3_3.dcm']);
    const contents = await Promise.all((await fs.readdir(moved)).map((name) => fs.readFile(path.join(moved, name), 'utf8')));
    expect(contents.sort()).toEqual(['first', 'second', 'third']);
  });

  it('gives up after a while, keeps it and rejects, so that the queue raises an alert', async () => {
    inUse.codes = Array.from({ length: 100 }, () => 'EBUSY');
    const { receiver } = await listen(processed);

    await expect(receiver.onMessageDelivered(image, 1)).rejects.toThrow('unlink failed: EBUSY');

    expect(await exists(image)).toBe(true);
    expect(inUse.tries).toBe(6);
  });

  it('does not try again after another failure', async () => {
    inUse.codes = ['EIO'];
    const { receiver } = await listen(processed);

    await expect(receiver.onMessageDelivered(image, 1)).rejects.toThrow('unlink failed: EIO');

    expect(inUse.tries).toBe(1);
  });

  it('does not delete a new copy of the image that got its name meanwhile', async () => {
    inUse.codes = ['EPERM'];
    inUse.afterTry = (file): Promise<void> => fs.writeFile(file, 'DICM, sent again');
    const { receiver } = await listen(processed);

    await expect(receiver.onMessageDelivered(image, 1)).rejects.toThrow('has been written again since');

    expect(await fs.readFile(image, 'utf8')).toBe('DICM, sent again');
  });

  it('has nothing left to do when the image is gone at the next try', async () => {
    inUse.codes = ['EPERM'];
    const { receiver } = await listen(processed);
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    inUse.afterTry = (file): Promise<void> => actual.unlink(file);

    await expect(receiver.onMessageDelivered(image, 1)).resolves.toBeUndefined();
  });

  describe('that the pipeline and the queue consumer finish at the same time (#742)', () => {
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

    it.each(['the same listener', 'the listener of a redeploy'])('raises no alert for an image that is being deleted (%s)', async (second) => {
      const letGo = holdFirstDelete('EPERM');
      const { receiver } = await listen(processed);
      const other = second === 'the same listener' ? receiver : (await listen(processed)).receiver;
      const first = receiver.onMessageDelivered(image, 1);
      await vi.waitFor(() => { expect(inUse.deleting).toBe(true); });

      const again = other.onMessageDelivered(image, 1);
      letGo();

      expect(await Promise.allSettled([first, again])).toEqual([{ status: 'fulfilled', value: undefined }, { status: 'fulfilled', value: undefined }]);
      expect(await exists(image)).toBe(false);
      expect(inUse.tries).toBe(2);
    });

    it('raises the alert when the image is left behind', async () => {
      const letGo = holdFirstDelete('EIO');
      const { receiver, take } = await listen(processed);
      await take();
      await vi.waitFor(() => { expect(inUse.deleting).toBe(true); });

      const delivered = receiver.onMessageDelivered(image, 1);
      letGo();

      await expect(delivered).rejects.toThrow('unlink failed: EIO');
      expect(inUse.tries).toBe(1);
      expect(await exists(image)).toBe(true);
    });

    it('does not take the delete of an earlier message for that of a new copy with the same name', async () => {
      const letGo = holdFirstDelete('EIO');
      const { receiver } = await listen(processed);
      const earlier = receiver.onMessageDelivered(image, 1);
      await vi.waitFor(() => { expect(inUse.deleting).toBe(true); });
      inUse.deleting = false;

      await expect(receiver.onMessageDelivered(image, 2)).resolves.toBeUndefined();

      expect(await exists(image)).toBe(false);
      letGo();
      await expect(earlier).rejects.toThrow('unlink failed: EIO');
    });
  });

  it('is not stopped before the image is deleted', async () => {
    inUse.codes = ['EBUSY', 'EBUSY'];
    const { receiver, take } = await listen(processed);
    await take();
    await vi.waitFor(() => { expect(inUse.tries).toBeGreaterThan(0); });

    expect((await receiver.onStop()).ok).toBe(true);

    expect(await exists(image)).toBe(false);
  });

  it('removes an image whose message was not stored', async () => {
    inUse.codes = ['EBUSY'];
    const { take } = await listen(async () => { throw new Error('the store is down'); });

    await expect(take()).rejects.toThrow('the store is down');

    expect(await exists(image)).toBe(false);
  });
});
