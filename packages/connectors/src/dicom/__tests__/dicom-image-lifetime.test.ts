// When a DICOM Listener deletes or moves an image: once the engine says that no message can still need it (#753).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stderr, type Result } from '@galvanigraph/core-util';
import { INPUT_STATE, type DispatchResult, type InputLookup, type InputState, type RawMessage } from '../../base.js';
import { exists } from '../../__fixtures__/exists.js';
import { everyInput, LISTENER_CHANNEL } from '../../__fixtures__/stored-image.js';
import { DicomReceiver, type DcmtkAssociationData, type DcmtkFileData, type DicomReceiverConfig } from '../dicom-receiver.js';
import { imageFileName } from '../image-name.js';

const logged = vi.hoisted((): Record<string, unknown>[] => []);
vi.mock('../../logger.js', async (importActual) => {
  const actual = await importActual<typeof import('../../logger.js')>();
  const line = (fields: Readonly<Record<string, unknown>>, msg: string): void => { logged.push({ ...fields, msg }); };
  return { ...actual, createConnectorLogger: () => ({ error: line, warn: line, info: line, debug: line }) };
});

const PROCESSED: DispatchResult = { messageId: 1, status: 'PROCESSED' };
/** Often enough for a test to wait for, or as good as never. */
const SOON_MS = 20;
const NEVER_MS = 3_600_000;
const HOUR_AGO = (): Date => new Date(Date.now() - 2 * 3_600_000);

let dir: string;
const started: DicomReceiver[] = [];

beforeEach(async () => {
  logged.length = 0;
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-lifetime-')));
});

afterEach(async () => {
  for (const receiver of started.splice(0)) await receiver.onStop();
  await fs.rm(dir, { recursive: true, force: true });
});

const waitFor = <T>(check: () => T | Promise<T>): Promise<T> => vi.waitFor(check, 15_000);
/** Enough for several passes. */
const passes = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, SOON_MS * 8); });

interface Image { readonly id: string; readonly file: string }

interface Stored { readonly id?: string; readonly channelId?: string; readonly uid?: string; readonly modified?: Date; readonly keep?: boolean }

async function image({ id = randomUUID(), channelId = LISTENER_CHANNEL, uid = '1.2.3', modified, keep = false }: Stored = {}): Promise<Image> {
  const file = path.join(dir, imageFileName({ uid, channelId, correlationId: id, keep }));
  await fs.writeFile(file, uid);
  if (modified) await fs.utimes(file, modified, modified);
  return { id, file };
}

interface Listening {
  /** Whether it has its images named so that they stay for good. */
  readonly keepsImages: boolean;
  readonly receiver: DicomReceiver;
  readonly take: (file: string) => Promise<void>;
  readonly associationEnds: (files: readonly string[]) => void;
}

interface Setup extends Partial<DicomReceiverConfig> {
  readonly lookup?: InputLookup;
  readonly sweepMs?: number;
  readonly result?: Partial<DispatchResult>;
  readonly dispatcher?: (raw: RawMessage) => Promise<Result<DispatchResult>>;
  readonly health?: (failure: Error | null) => void;
}

async function listen({ lookup = everyInput(), sweepMs = NEVER_MS, result = {}, dispatcher, health, ...overrides }: Setup = {}): Promise<Listening> {
  let onFile: (data: DcmtkFileData) => Promise<void> = async () => undefined;
  let onAssociation: (data: DcmtkAssociationData) => void = () => undefined;
  let keepsImages = false;
  const receiver = new DicomReceiver({
    port: 4242, storageDir: dir, aeTitle: 'GALVANIGRAPH', connectionTimeoutMs: 10_000, maxInstanceBytes: 1_000_000,
    dispatchMode: 'PER_FILE', postAction: 'DELETE', moveToDirectory: '', channelId: LISTENER_CHANNEL,
    roots: { allowed: [dir], denied: [] }, ...overrides,
  }, ({ keepsImages: keeps }) => { keepsImages = keeps; return { ok: true, error: null, value: {
      onFileReceived: (listener) => { onFile = listener; },
      onAssociationComplete: (listener) => { onAssociation = listener; },
      onEvent: () => undefined,
      start: async () => ({ ok: true, value: undefined, error: null }),
      stop: async () => undefined,
      halt: async () => undefined,
  } }; }, sweepMs);
  receiver.setDispatcher(dispatcher ?? (async () => ({ ok: true, value: { ...PROCESSED, ...result }, error: null })));
  receiver.setInputLookup(lookup);
  if (health) receiver.setHealthHandler(health);
  expect((await receiver.onStart()).ok).toBe(true);
  started.push(receiver);
  const association = { associationId: `assoc-${randomUUID()}`, associationDir: dir, callingAE: 'SCANNER', calledAE: 'GALVANIGRAPH', source: '127.0.0.1:4242' };
  return {
    receiver,
    keepsImages,
    take: (file) => onFile({ ...association, filePath: file, instance: { dataset: {} } }),
    associationEnds: (files) => { onAssociation({ ...association, files, durationMs: 1, released: true }); },
  };
}

/** Answers from what a test sets, and keeps what was asked. */
function states(known: ReadonlyMap<string, InputState>): { readonly lookup: InputLookup; readonly asked: string[][] } {
  const asked: string[][] = [];
  return {
    asked,
    lookup: async (ids) => {
      asked.push([...ids]);
      return { ok: true, value: new Map([...known].filter(([id]) => ids.includes(id))), error: null };
    },
  };
}

describe('at the end of a run', () => {
  it('deletes the image that is done with, without waiting for a pass over the directory', async () => {
    const { take } = await listen();
    const { file } = await image();

    await take(file);

    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });

  it('gives its message the id in its name', async () => {
    const dispatched = vi.fn(async (_raw: RawMessage): Promise<Result<DispatchResult>> => ({ ok: true, value: PROCESSED, error: null }));
    const { take } = await listen({ dispatcher: dispatched });
    const { file, id } = await image();

    await take(file);

    expect(dispatched.mock.calls[0]?.[0].sourceMap).toMatchObject({ correlationId: id });
  });

  it.each<[string, Partial<DispatchResult>]>([
    ['the message ended with an error', { status: 'ERROR' }],
    ['a destination failed although the sender was answered with success', { destinationFailed: true }],
    ['a destination is on a queue', { queued: true }],
  ])('does not even ask about the image when %s', async (_case, result) => {
    const { lookup, asked } = states(new Map());
    const { receiver, take } = await listen({ lookup, result });
    const { file } = await image();

    await take(file);
    await receiver.onStop();

    expect(asked).toEqual([]);
    expect(await exists(file)).toBe(true);
  });

  it('keeps the image while a message still needs it', async () => {
    const { receiver, take } = await listen({ lookup: everyInput(INPUT_STATE.NEEDED) });
    const { file } = await image();

    await take(file);
    await receiver.onStop();

    expect(await exists(file)).toBe(true);
  });

  it('asks once about the images of runs that end close together', async () => {
    const all = await Promise.all(Array.from({ length: 20 }, () => image()));
    const { lookup, asked } = states(new Map(all.map(({ id }) => [id, INPUT_STATE.DONE])));
    const { receiver, take } = await listen({ lookup, postAction: 'DELETE' });
    await waitFor(() => { expect(asked).toHaveLength(1); });
    const later = await Promise.all(Array.from({ length: 20 }, () => image()));

    await Promise.all(later.map(({ file }) => take(file)));
    await receiver.onStop();

    // The pass at the start, the first run, and the others together.
    expect(asked.length).toBeLessThanOrEqual(3);
    expect(new Set(asked.slice(1).flat())).toEqual(new Set(later.map(({ id }) => id)));
  });

  it('is not stopped before the images of the runs that ended are looked up and deleted', async () => {
    const { receiver, take } = await listen();
    const first = await image();
    const second = await image();
    await take(first.file);
    await take(second.file);

    expect((await receiver.onStop()).ok).toBe(true);

    expect(await exists(first.file)).toBe(false);
    expect(await exists(second.file)).toBe(false);
  });

  it('is stopped all the same when the lookup does not answer', async () => {
    const { receiver, take } = await listen({ lookup: () => new Promise(() => undefined) });
    const { file } = await image();
    await take(file);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let stopped = false;
    void receiver.onStop().then(({ ok }) => { stopped = ok; });
    try {
      for (let second = 0; second < 20 && !stopped; second += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => { setImmediate(resolve); });
      }
    } finally {
      vi.useRealTimers();
    }
    expect(stopped).toBe(true);
    expect(await exists(file)).toBe(true);
    // A second stop would wait for the lookup again, in real time.
    started.length = 0;
  });

  it('deletes nothing when the lookup answers after a halt', async () => {
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const { file } = await image();
    // Of the pass at the start, and of the run.
    const lookup = vi.fn<InputLookup>(async (ids) => { await answered; return everyInput()(ids); }).mockImplementationOnce(everyInput(INPUT_STATE.NEEDED));
    const { receiver, take } = await listen({ lookup });
    await waitFor(() => { expect(lookup).toHaveBeenCalledTimes(1); });
    await take(file);
    await waitFor(() => { expect(lookup).toHaveBeenCalledTimes(2); });
    expect((await receiver.onHalt()).ok).toBe(true);

    answer();
    await passes();

    expect(await exists(file)).toBe(true);
  });

  it('asks nothing about a run that ends after a halt', async () => {
    let end = (): void => undefined;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    const { lookup, asked } = states(new Map());
    const { receiver, take } = await listen({
      lookup, dispatcher: async ({ onStored }) => { onStored?.({ recoverable: true }); await ended; return { ok: true, value: PROCESSED, error: null }; },
    });
    await take((await image()).file);
    expect((await receiver.onHalt()).ok).toBe(true);

    end();
    await passes();

    expect(asked).toEqual([]);
  });

  it('moves every image of an association, by one id', async () => {
    const { lookup, asked } = states(new Map());
    const moveTo = path.join(dir, 'moved');
    const { associationEnds } = await listen({
      lookup: async (ids) => { await lookup(ids); return everyInput()(ids); }, dispatchMode: 'PER_ASSOCIATION', postAction: 'MOVE', moveToDirectory: moveTo,
    });
    const { id, file } = await image({ uid: '1.2.1' });
    const other = await image({ uid: '1.2.2', id });

    associationEnds([file, other.file]);

    await waitFor(async () => { expect((await fs.readdir(moveTo)).sort()).toEqual([file, other.file].map((f) => path.basename(f)).sort()); });
    // The pass at the start may have asked too.
    expect(new Set(asked.flat())).toEqual(new Set([id]));
    expect(await exists(file)).toBe(false);
  });
});

describe('a pass over the directory', () => {
  it('deletes, at the start, an image that was done with while the channel was stopped', async () => {
    const { file } = await image();

    await listen();

    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });

  it('deletes an image once the last message that needed it has ended', async () => {
    const { file, id } = await image();
    const known = new Map<string, InputState>([[id, INPUT_STATE.NEEDED]]);
    await listen({ lookup: states(known).lookup, sweepMs: SOON_MS });
    await passes();
    expect(await exists(file)).toBe(true);

    known.set(id, INPUT_STATE.DONE);

    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });

  it('keeps the images while the lookup fails, reports it for an alert, and deletes them once it works', async () => {
    const { file } = await image();
    let down = true;
    const health: (string | undefined)[] = [];
    await listen({ sweepMs: SOON_MS, health: (failure) => { health.push(failure?.message); }, lookup: async (ids) => (down ? { ok: false, value: null, error: stderr('the store is down') } : everyInput()(ids)) });
    await waitFor(() => { expect(health).toContain('Whether DICOM images are done with could not be read, so they pile up (the store is down)'); });
    await passes();
    expect(await exists(file)).toBe(true);
    expect(logged).toContainEqual(expect.objectContaining({ errMsg: 'the store is down', msg: expect.stringContaining('they are kept, and it is tried again') }));

    down = false;

    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });

  it('leaves the images of another channel in the same directory, and files that no Listener stored', async () => {
    const mine = await image();
    const theirs = await image({ channelId: randomUUID() });
    const byHand = path.join(dir, '1.2.3.dcm');
    await fs.writeFile(byHand, 'DICM');
    const { lookup, asked } = states(new Map([[mine.id, INPUT_STATE.DONE], [theirs.id, INPUT_STATE.DONE]]));

    await listen({ lookup });

    await waitFor(async () => { expect(await exists(mine.file)).toBe(false); });
    expect(asked).toEqual([[mine.id]]);
    expect(await exists(theirs.file)).toBe(true);
    expect(await exists(byHand)).toBe(true);
  });

  it.each<[string, Setup]>([
    ['no post-action', { postAction: 'NONE' }],
    ['the storage directory as the one to move to', { postAction: 'MOVE' }],
  ])('does not ask about images that stay: %s', async (_case, setup) => {
    const { file } = await image();
    const { lookup, asked } = states(new Map());

    const { keepsImages } = await listen({ ...setup, moveToDirectory: dir, lookup, sweepMs: SOON_MS });
    await passes();

    expect(keepsImages).toBe(true);
    expect(asked).toEqual([]);
    expect(await exists(file)).toBe(true);
  });

  it('leaves the images alone that go with their message, and looks once at each start for those without one', async () => {
    const done = await image({ modified: HOUR_AGO() });
    const orphan = await image({ modified: HOUR_AGO() });
    const { lookup, asked } = states(new Map([[done.id, INPUT_STATE.DONE]]));

    const { receiver, keepsImages, take } = await listen({ postAction: 'WITH_MESSAGE', lookup, sweepMs: SOON_MS });
    await take(done.file);
    await waitFor(() => { expect(logged).toContainEqual(expect.objectContaining({ images: 1, msg: expect.stringContaining('have no message in the channel any more') })); });
    await passes();
    await receiver.onStop();

    expect(keepsImages).toBe(false);
    expect(asked.map((ids) => [...ids].sort())).toEqual([[done.id, orphan.id].sort()]);
    expect(await exists(done.file)).toBe(true);
    expect(await exists(orphan.file)).toBe(true);
  });

  it('looks for images without a message again when the database was away at the start', async () => {
    await image({ modified: HOUR_AGO() });
    let asked = 0;
    await listen({ postAction: 'WITH_MESSAGE', sweepMs: SOON_MS, lookup: async () => {
      asked += 1;
      return asked === 1 ? { ok: false, value: null, error: stderr('the store is down') } : { ok: true, value: new Map(), error: null };
    } });

    await waitFor(() => { expect(logged).toContainEqual(expect.objectContaining({ images: 1, msg: expect.stringContaining('have no message in the channel any more') })); });
    await passes();
    expect(asked).toBe(2);
  });

  it('leaves an image for good that came while the channel had no post-action', async () => {
    const { file } = await image({ keep: true });
    const { lookup, asked } = states(new Map());

    const { receiver, take } = await listen({ lookup, sweepMs: SOON_MS });
    await take(file);
    await passes();
    await receiver.onStop();

    expect(asked).toEqual([]);
    expect(await exists(file)).toBe(true);
  });

  it('leaves an image that someone put back for a reprocess, until the next start', async () => {
    const { file } = await image();
    const { receiver } = await listen({ sweepMs: SOON_MS });
    await waitFor(async () => { expect(await exists(file)).toBe(false); });

    await fs.writeFile(file, 'put back');
    await passes();
    expect(await exists(file)).toBe(true);

    await receiver.onStop();
    expect((await receiver.onStart()).ok).toBe(true);
    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });

  it('deletes an image that someone put back once the reprocess that needed it has ended', async () => {
    const { file, id } = await image();
    const known = new Map<string, InputState>([[id, INPUT_STATE.DONE]]);
    const { lookup, asked } = states(known);
    await listen({ lookup, sweepMs: SOON_MS });
    await waitFor(async () => { expect(await exists(file)).toBe(false); });

    known.set(id, INPUT_STATE.NEEDED);
    const before = asked.length;
    await fs.writeFile(file, 'put back');
    // The second look after it was put back starts once the first has seen that a message needs it.
    await waitFor(() => { expect(asked.length).toBeGreaterThan(before + 1); });
    expect(await exists(file)).toBe(true);

    known.set(id, INPUT_STATE.DONE);
    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });

  it('leaves an association whose message still has to be made', async () => {
    const { file, id } = await image();
    const list = path.join(dir, '.galvanigraph-pending', LISTENER_CHANNEL, `assoc-${id}.jsonl`);
    await fs.mkdir(path.dirname(list), { recursive: true });
    await fs.writeFile(list, `\n${JSON.stringify({ file: path.basename(file), callingAE: 'A', calledAE: 'B' })}`);
    const { lookup, asked } = states(new Map([[id, INPUT_STATE.DONE]]));

    await listen({ lookup, sweepMs: SOON_MS, dispatcher: async () => ({ ok: false, value: null, error: stderr('the store is down') }) });
    await passes();

    expect(asked).toEqual([]);
    expect(await exists(file)).toBe(true);
  });

  it('asks about a limited number of images at a time', async () => {
    const all = await Promise.all(Array.from({ length: 501 }, () => image()));
    const { lookup, asked } = states(new Map(all.map(({ id }) => [id, INPUT_STATE.NEEDED])));

    await listen({ lookup });

    await waitFor(() => { expect(asked.map((ids) => ids.length)).toEqual([500, 1]); });
  });

  it('does not begin while the one before it runs', async () => {
    await image();
    let running = 0;
    let most = 0;
    let ended = 0;
    await listen({
      sweepMs: SOON_MS,
      lookup: async (ids) => {
        running += 1;
        most = Math.max(most, running);
        await passes();
        running -= 1;
        ended += 1;
        return everyInput(INPUT_STATE.NEEDED)(ids);
      },
    });

    await waitFor(() => { expect(ended).toBeGreaterThanOrEqual(2); });

    expect(most).toBe(1);
  });

  it('deletes nothing after a stop', async () => {
    const { file, id } = await image();
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const lookup = vi.fn<InputLookup>(async () => { await answered; return { ok: true, value: new Map([[id, INPUT_STATE.DONE]]), error: null }; });
    const { receiver } = await listen({ lookup });
    await waitFor(() => { expect(lookup).toHaveBeenCalled(); });
    expect((await receiver.onStop()).ok).toBe(true);

    answer();
    await passes();

    expect(await exists(file)).toBe(true);
  });

  it('reports the images that cannot be moved, for an alert, and logs each once', async () => {
    const { file, id } = await image();
    const health: (Error | null)[] = [];
    await listen({ sweepMs: SOON_MS, postAction: 'MOVE', moveToDirectory: path.join(os.tmpdir(), 'not-allowed'), health: (failure) => { health.push(failure); } });

    await waitFor(() => { expect(health.filter((failure) => failure !== null).length).toBeGreaterThanOrEqual(3); });

    expect(await exists(file)).toBe(true);
    expect(health.find((failure) => failure !== null)?.message).toMatch(/^DICOM post-action failed for 1 file\(s\), left in place: .*FILE_CONNECTOR_ROOTS/);
    expect(logged.filter(({ msg }) => String(msg).startsWith('DICOM post-action failed'))).toEqual([expect.objectContaining({ correlationId: id })]);
  });

  it('finishes a move that was cut off', async () => {
    const { file } = await image();
    const moveTo = path.join(dir, 'moved');
    const moved = path.join(moveTo, path.basename(file));
    await fs.mkdir(moveTo);
    await fs.link(file, moved);

    await listen({ postAction: 'MOVE', moveToDirectory: moveTo });

    await waitFor(async () => { expect(await exists(file)).toBe(false); });
    expect(await fs.readFile(moved, 'utf8')).toBe('1.2.3');
  });
});

describe('an image whose message was deleted or pruned', () => {
  const GONE = 'DICOM images have no message in the channel any more';
  const lines = (): Record<string, unknown>[] => logged.filter((entry) => String(entry['msg']).startsWith(GONE));

  it('is kept, counted for the channel and asked about once', async () => {
    const first = await image({ modified: HOUR_AGO() });
    const second = await image({ modified: HOUR_AGO() });
    const { lookup, asked } = states(new Map());
    await listen({ lookup, sweepMs: SOON_MS });
    await waitFor(() => { expect(lines()).toHaveLength(1); });
    await passes();

    expect(lines()).toEqual([expect.objectContaining({ channelId: LISTENER_CHANNEL, directory: dir, images: 2, total: 2 })]);
    expect(asked).toHaveLength(1);

    const third = await image({ modified: HOUR_AGO() });
    await waitFor(() => { expect(lines()).toHaveLength(2); });

    expect(lines()[1]).toMatchObject({ images: 1, total: 3 });
    expect(await Promise.all([first, second, third].map(({ file }) => exists(file)))).toEqual([true, true, true]);
  });

  it('is counted again at each start, and no more once someone has removed it', async () => {
    const first = await image({ modified: HOUR_AGO() });
    await image({ modified: HOUR_AGO() });
    const { receiver } = await listen({ lookup: states(new Map()).lookup, sweepMs: SOON_MS });
    await waitFor(() => { expect(lines()).toHaveLength(1); });
    await receiver.onStop();
    expect((await receiver.onStart()).ok).toBe(true);
    await waitFor(() => { expect(lines()).toHaveLength(2); });
    expect(lines()[1]).toMatchObject({ images: 2, total: 2 });

    await fs.rm(first.file);
    await image({ modified: HOUR_AGO() });
    await waitFor(() => { expect(lines()).toHaveLength(3); });

    expect(lines()[2]).toMatchObject({ images: 1, total: 2 });
  });

  it('is not counted when it came just now: its message may not be stored yet', async () => {
    const { file, id } = await image();
    const known = new Map<string, InputState>();
    await listen({ lookup: states(known).lookup, sweepMs: SOON_MS });
    await passes();
    expect(lines()).toEqual([]);
    expect(await exists(file)).toBe(true);

    known.set(id, INPUT_STATE.DONE);

    await waitFor(async () => { expect(await exists(file)).toBe(false); });
  });
});
