// ===========================================
// DICOM Receiver Tests
// ===========================================

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { stderr, type Result } from '@galvanigraph/core-util';
import type { MessageDispatcher, RawMessage, DispatchResult } from '../../base.js';
import { exists } from '../../__fixtures__/exists.js';
import {
  DicomReceiver,
  type DicomReceiverConfig,
  type DcmtkReceiver,
  type DcmtkFileData,
  type DcmtkAssociationData,
  type ReceiverFactory,
} from '../dicom-receiver.js';

function makeConfig(overrides?: Partial<DicomReceiverConfig>): DicomReceiverConfig {
  return {
    port: 4242,
    storageDir: '/data/dicom',
    aeTitle: 'GALVANIGRAPH',
    connectionTimeoutMs: 10_000,
    maxInstanceBytes: 1_000_000,
    dispatchMode: 'PER_FILE',
    postAction: 'DELETE',
    moveToDirectory: '',
    channelId: 'channel-1',
    roots: { allowed: ['/data', os.tmpdir()], denied: [] },
    ...overrides,
  };
}

function makeFileData(overrides?: Partial<DcmtkFileData>): DcmtkFileData {
  return {
    filePath: '/data/dicom/assoc-1/image.dcm',
    associationId: 'assoc-1',
    associationDir: '/data/dicom/assoc-1',
    callingAE: 'SCANNER',
    calledAE: 'GALVANIGRAPH',
    source: '192.168.1.10:4242',
    instance: {
      dataset: {
        patientName: 'DOE^JOHN',
        patientID: 'P12345',
        studyInstanceUID: '1.2.3.4.5',
        modality: 'CT',
      },
    },
    ...overrides,
  };
}

function makeAssociationData(overrides?: Partial<DcmtkAssociationData>): DcmtkAssociationData {
  return {
    associationId: 'assoc-1',
    associationDir: '/data/dicom/assoc-1',
    callingAE: 'SCANNER',
    calledAE: 'GALVANIGRAPH',
    source: '192.168.1.10:4242',
    files: ['/data/dicom/assoc-1/img1.dcm', '/data/dicom/assoc-1/img2.dcm'],
    durationMs: 500,
    released: true,
    ...overrides,
  };
}

interface MockReceiver extends DcmtkReceiver {
  fileHandler: ((data: DcmtkFileData) => Promise<void>) | null;
  assocHandler: ((data: DcmtkAssociationData) => void) | null;
  errorHandler: ((data: { readonly error: Error }) => void) | null;
  start: Mock<DcmtkReceiver['start']>;
  stop: Mock<DcmtkReceiver['stop']>;
  halt: Mock<DcmtkReceiver['halt']>;
}

function makeMockReceiver(): MockReceiver {
  const mock: MockReceiver = {
    fileHandler: null,
    assocHandler: null,
    errorHandler: null,
    onFileReceived(listener) { mock.fileHandler = listener; },
    onAssociationComplete(listener) { mock.assocHandler = listener; },
    onEvent(event, listener) {
      if (event === 'error') mock.errorHandler = listener;
    },
    start: vi.fn<DcmtkReceiver['start']>(async () => ({ ok: true as const, value: undefined as void, error: null })),
    stop: vi.fn<DcmtkReceiver['stop']>(async () => {}),
    halt: vi.fn<DcmtkReceiver['halt']>(async () => {}),
  };
  return mock;
}

function makeMockFactory(mock: MockReceiver): ReceiverFactory {
  return () => ({ ok: true as const, value: mock, error: null });
}

function makeFailingFactory(message: string): ReceiverFactory {
  return () => ({ ok: false as const, value: null, error: stderr(message) });
}

function makeDispatcher(response?: Result<DispatchResult>): MessageDispatcher {
  const defaultResponse: Result<DispatchResult> = {
    ok: true,
    value: { messageId: 1 },
    error: null,
  };
  return vi.fn(async () => response ?? defaultResponse);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('DicomReceiver.onDeploy', () => {
  it('succeeds with valid config', async () => {
    const receiver = new DicomReceiver(makeConfig());
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(true);
  });

  it('fails when port is out of range (0)', async () => {
    const receiver = new DicomReceiver(makeConfig({ port: 0 }));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when port is out of range (70000)', async () => {
    const receiver = new DicomReceiver(makeConfig({ port: 70000 }));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when storageDir is empty', async () => {
    const receiver = new DicomReceiver(makeConfig({ storageDir: '' }));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when aeTitle exceeds 16 characters', async () => {
    const receiver = new DicomReceiver(makeConfig({ aeTitle: 'A'.repeat(17) }));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('fails when postAction is MOVE but moveToDirectory is empty', async () => {
    const receiver = new DicomReceiver(makeConfig({ postAction: 'MOVE', moveToDirectory: '' }));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('succeeds when postAction is MOVE with valid moveToDirectory', async () => {
    const receiver = new DicomReceiver(makeConfig({ postAction: 'MOVE', moveToDirectory: '/data/processed' }));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(true);
  });

  // #313: a deployer could point the listener at any directory the server can write.
  it.each([
    ['storageDir is outside the roots', { storageDir: '/etc/galvanigraph' }, 'outside FILE_CONNECTOR_ROOTS'],
    ['storageDir is relative', { storageDir: 'data/dicom' }, 'must be absolute'],
    ['moveToDirectory is outside the roots', { postAction: 'MOVE', moveToDirectory: '/srv/app' }, 'outside FILE_CONNECTOR_ROOTS'],
    ['storageDir is in a denied directory', { roots: { allowed: ['/data'], denied: ['/data/dicom'] } }, "server's own directories"],
    ['no roots are set', { roots: { allowed: [], denied: [] } }, 'FILE_CONNECTOR_ROOTS is not set'],
  ] as const)('fails when %s', async (_case, overrides, message) => {
    const receiver = new DicomReceiver(makeConfig(overrides as Partial<DicomReceiverConfig>));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.error.message).toContain(message);
  });

  it('ignores moveToDirectory when the post-action is not MOVE', async () => {
    const receiver = new DicomReceiver(makeConfig({ postAction: 'DELETE', moveToDirectory: '/srv/app' }));
    expect((await receiver.onDeploy()).ok).toBe(true);
  });
});

describe('DicomReceiver.onStart', () => {
  it('fails when dispatcher is not set', async () => {
    const mock = makeMockReceiver();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    const result = await receiver.onStart();
    expect(result.ok).toBe(false);
  });

  it('creates underlying receiver and starts it', async () => {
    const mock = makeMockReceiver();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    receiver.setDispatcher(makeDispatcher());
    const result = await receiver.onStart();
    expect(result.ok).toBe(true);
    expect(mock.start).toHaveBeenCalledTimes(1);
  });

  it('fails when factory returns error', async () => {
    const receiver = new DicomReceiver(makeConfig(), makeFailingFactory('Factory failed'));
    receiver.setDispatcher(makeDispatcher());
    const result = await receiver.onStart();
    expect(result.ok).toBe(false);
  });

  it('fails when underlying start fails', async () => {
    const mock = makeMockReceiver();
    mock.start.mockResolvedValue({ ok: false, value: null, error: stderr('Start failed') });
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    receiver.setDispatcher(makeDispatcher());
    const result = await receiver.onStart();
    expect(result.ok).toBe(false);
  });
});

describe('DicomReceiver PER_FILE dispatch', () => {
  it('dispatches with filePath as content and metadata in sourceMap', async () => {
    const mock = makeMockReceiver();
    const dispatcher = makeDispatcher();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    receiver.setDispatcher(dispatcher);
    await receiver.onStart();

    const fileData = makeFileData();
    await mock.fileHandler!(fileData);

    await vi.waitFor(() => {
      expect(dispatcher).toHaveBeenCalledTimes(1);
    });

    const raw = (dispatcher as ReturnType<typeof vi.fn>).mock.calls[0]![0] as RawMessage;
    expect(raw.content).toBe('/data/dicom/assoc-1/image.dcm');
    expect(raw.sourceMap['patientName']).toBe('DOE^JOHN');
    expect(raw.sourceMap['patientID']).toBe('P12345');
    expect(raw.sourceMap['studyInstanceUID']).toBe('1.2.3.4.5');
    expect(raw.sourceMap['callingAE']).toBe('SCANNER');
    expect(raw.sourceMap['calledAE']).toBe('GALVANIGRAPH');
    expect(raw.sourceMap['associationId']).toBe('assoc-1');
  });

  it('refuses the file, so its sender keeps it, when dispatcher is null', async () => {
    const mock = makeMockReceiver();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    const dispatcher = makeDispatcher();
    receiver.setDispatcher(dispatcher);
    await receiver.onStart();

    await receiver.onUndeploy();

    await expect(mock.fileHandler!(makeFileData())).rejects.toThrow('stopping');
    expect(dispatcher).not.toHaveBeenCalled();
  });
});

describe('DicomReceiver while it stops', () => {
  it.each(['PER_FILE', 'PER_ASSOCIATION'] as const)('refuses a file, so its sender keeps it (%s)', async (dispatchMode) => {
    const mock = makeMockReceiver();
    const dispatcher = makeDispatcher();
    const receiver = new DicomReceiver(makeConfig({ dispatchMode }), makeMockFactory(mock));
    receiver.setDispatcher(dispatcher);
    await receiver.onStart();
    await receiver.onStop();

    await expect(mock.fileHandler!(makeFileData())).rejects.toThrow('stopping');
    expect(dispatcher).not.toHaveBeenCalled();
  });
});

describe('DicomReceiver PER_ASSOCIATION dispatch', () => {
  it('dispatches association data as JSON array content', async () => {
    const mock = makeMockReceiver();
    const dispatcher = makeDispatcher();
    const receiver = new DicomReceiver(
      makeConfig({ dispatchMode: 'PER_ASSOCIATION' }),
      makeMockFactory(mock),
    );
    receiver.setDispatcher(dispatcher);
    await receiver.onStart();

    const assocData = makeAssociationData();
    mock.assocHandler!(assocData);

    await vi.waitFor(() => {
      expect(dispatcher).toHaveBeenCalledTimes(1);
    });

    const raw = (dispatcher as ReturnType<typeof vi.fn>).mock.calls[0]![0] as RawMessage;
    const files = JSON.parse(raw.content) as string[];
    expect(files).toHaveLength(2);
    expect(raw.sourceMap['callingAE']).toBe('SCANNER');
    expect(raw.sourceMap['fileCount']).toBe(2);
    expect(raw.sourceMap['durationMs']).toBe(500);
  });
});

describe('DicomReceiver post-action', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-receiver-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function storedFile(name: string): Promise<string> {
    const filePath = path.join(dir, name);
    await fs.writeFile(filePath, 'DICM');
    return filePath;
  }

  async function receiveFile(filePath: string, response: Result<DispatchResult>, overrides?: Partial<DicomReceiverConfig>): Promise<DicomReceiver> {
    const mock = makeMockReceiver();
    const dispatcher = makeDispatcher(response);
    const receiver = new DicomReceiver(makeConfig({ storageDir: dir, ...overrides }), makeMockFactory(mock));
    receiver.setDispatcher(dispatcher);
    await receiver.onStart();
    await mock.fileHandler!(makeFileData({ filePath }));
    expect(dispatcher).toHaveBeenCalledTimes(1);
    return receiver;
  }

  it('deletes the file once every destination has it', async () => {
    const filePath = await storedFile('a.dcm');
    await receiveFile(filePath, { ok: true, value: { messageId: 1, status: 'PROCESSED' }, error: null });
    await vi.waitFor(async () => { expect(await exists(filePath)).toBe(false); });
  });

  // #320 review: under AUTO_BEFORE and AUTO_AFTER_TRANSFORMER a failed destination is reported as success.
  it('keeps the file when a destination failed although the sender was answered with success', async () => {
    const filePath = await storedFile('a.dcm');
    await receiveFile(filePath, { ok: true, value: { messageId: 1, status: 'PROCESSED', destinationFailed: true }, error: null });
    await new Promise((r) => { setTimeout(r, 50); });
    expect(await exists(filePath)).toBe(true);
  });

  it('does nothing and throws nothing when the file was already deleted', async () => {
    const receiver = new DicomReceiver(makeConfig({ storageDir: dir }));
    await expect(receiver.onMessageDelivered(path.join(dir, 'gone.dcm'), 1)).resolves.toBeUndefined();
  });

  it('throws when a queued message\'s post-action fails, so the queue raises an alert', async () => {
    const filePath = await storedFile('a.dcm');
    const receiver = new DicomReceiver(makeConfig({
      storageDir: dir, postAction: 'MOVE', moveToDirectory: '/srv/not-allowed', roots: { allowed: [dir], denied: [] },
    }));
    await expect(receiver.onMessageDelivered(filePath, 1)).rejects.toThrow('FILE_CONNECTOR_ROOTS');
    expect(await exists(filePath)).toBe(true);
  });

  it('keeps the file when the message was recorded with an error', async () => {
    const filePath = await storedFile('a.dcm');
    await receiveFile(filePath, { ok: true, value: { messageId: 1, status: 'ERROR' }, error: null });
    await new Promise((r) => { setTimeout(r, 50); });
    expect(await exists(filePath)).toBe(true);
  });

  it('keeps the file while a queued destination waits, and deletes it when the queue delivers', async () => {
    const filePath = await storedFile('a.dcm');
    const receiver = await receiveFile(filePath, { ok: true, value: { messageId: 1, status: 'PROCESSED', queued: true }, error: null });
    await new Promise((r) => { setTimeout(r, 50); });
    expect(await exists(filePath)).toBe(true);

    await receiver.onMessageDelivered(filePath, 1);
    expect(await exists(filePath)).toBe(false);
  });

  it('moves every file of a queued association when the queue delivers', async () => {
    const files = [await storedFile('1.dcm'), await storedFile('2.dcm')];
    const moveTo = path.join(dir, 'done');
    const mock = makeMockReceiver();
    const dispatcher = makeDispatcher({ ok: true, value: { messageId: 1, queued: true }, error: null });
    const receiver = new DicomReceiver(
      makeConfig({ storageDir: dir, dispatchMode: 'PER_ASSOCIATION', postAction: 'MOVE', moveToDirectory: moveTo }),
      makeMockFactory(mock),
    );
    receiver.setDispatcher(dispatcher);
    await receiver.onStart();
    mock.assocHandler!(makeAssociationData({ files }));
    await vi.waitFor(() => { expect(dispatcher).toHaveBeenCalledTimes(1); });
    expect(await exists(files[0]!)).toBe(true);

    await receiver.onMessageDelivered(JSON.stringify(files), 1);
    expect(await fs.readdir(moveTo)).toEqual(['1.dcm', '2.dcm']);
    expect(await exists(files[0]!)).toBe(false);
  });

  describe('that it moves (#741)', () => {
    let moveTo: string;

    /** Stores an image under the name, and finishes its message. */
    async function moveImage(name: string, content: string, messageId: number, target = moveTo): Promise<void> {
      const filePath = path.join(dir, name);
      await fs.writeFile(filePath, content);
      await new DicomReceiver(makeConfig({ storageDir: dir, postAction: 'MOVE', moveToDirectory: target })).onMessageDelivered(filePath, messageId);
    }

    async function moved(): Promise<Record<string, string>> {
      const names = (await fs.readdir(moveTo)).sort();
      return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(moveTo, name), 'utf8')] as const)));
    }

    beforeEach(() => { moveTo = path.join(dir, 'done'); });

    it('keeps every copy of an image that is sent again', async () => {
      await moveImage('1.2.3.dcm', 'first', 1);
      await moveImage('1.2.3.dcm', 'second', 2);
      await moveImage('1.2.3.dcm', 'third', 3);

      expect(await moved()).toEqual({ '1.2.3.dcm': 'first', '1.2.3_2.dcm': 'second', '1.2.3_3.dcm': 'third' });
      expect(await fs.readdir(dir)).toEqual(['done']);
    });

    it('counts on from the number that a copy has in the storage directory', async () => {
      await moveImage('1.2.3_2.dcm', 'first', 1);
      await moveImage('1.2.3_2.dcm', 'second', 2);

      expect(await moved()).toEqual({ '1.2.3_2.dcm': 'first', '1.2.3_3.dcm': 'second' });
    });

    it('counts on from a number of two digits', async () => {
      await moveImage('1.2.3_10.dcm', 'first', 1);
      await moveImage('1.2.3_10.dcm', 'second', 2);

      expect(await moved()).toEqual({ '1.2.3_10.dcm': 'first', '1.2.3_11.dcm': 'second' });
    });

    it('keeps every copy when two are moved at the same time', async () => {
      const other = await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-other-'));
      try {
        await fs.writeFile(path.join(other, '1.2.3.dcm'), 'of the other listener');
        const second = new DicomReceiver(makeConfig({ storageDir: other, postAction: 'MOVE', moveToDirectory: moveTo, channelId: 'channel-2' }));

        await Promise.all([moveImage('1.2.3.dcm', 'of this one', 1), second.onMessageDelivered(path.join(other, '1.2.3.dcm'), 1)]);

        expect(Object.keys(await moved())).toEqual(['1.2.3.dcm', '1.2.3_2.dcm']);
        expect(Object.values(await moved()).sort()).toEqual(['of the other listener', 'of this one']);
      } finally {
        await fs.rm(other, { recursive: true, force: true });
      }
    });

    it('finishes a move that was cut off, and makes no second copy of it', async () => {
      await fs.mkdir(moveTo);
      await fs.writeFile(path.join(dir, '1.2.3.dcm'), 'first');
      await fs.link(path.join(dir, '1.2.3.dcm'), path.join(moveTo, '1.2.3.dcm'));

      await new DicomReceiver(makeConfig({ storageDir: dir, postAction: 'MOVE', moveToDirectory: moveTo })).onMessageDelivered(path.join(dir, '1.2.3.dcm'), 1);

      expect(await moved()).toEqual({ '1.2.3.dcm': 'first' });
      expect(await exists(path.join(dir, '1.2.3.dcm'))).toBe(false);
    });

    it('leaves an image where it is when the storage directory is also the target', async () => {
      await moveImage('1.2.3.dcm', 'first', 1, dir);

      expect(await fs.readdir(dir)).toEqual(['1.2.3.dcm']);
    });
  });

  it('touches nothing when the delivered content is not a path or a list of paths', async () => {
    const filePath = await storedFile('a.dcm');
    const receiver = new DicomReceiver(makeConfig({ storageDir: dir }));
    await receiver.onMessageDelivered('[not json', 1);
    await expect(receiver.onMessageDelivered('{"a":1}', 1)).rejects.toThrow('must be absolute');
    expect(await exists(filePath)).toBe(true);
  });

  // #313: the path comes back from the stored message, so it is checked again.
  it('deletes nothing outside the storage directory', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-outside-'));
    const victim = path.join(outside, 'keep.dcm');
    await fs.writeFile(victim, 'DICM');
    try {
      const receiver = new DicomReceiver(makeConfig({ storageDir: dir }));
      await expect(receiver.onMessageDelivered(victim, 1)).rejects.toThrow('not a file in the DICOM storage directory');
      await expect(receiver.onMessageDelivered(path.join(dir, '..', path.basename(outside), 'keep.dcm'), 1)).rejects.toThrow();
      expect(await exists(victim)).toBe(true);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('moves nothing into a directory outside the roots', async () => {
    const filePath = await storedFile('a.dcm');
    const receiver = new DicomReceiver(makeConfig({
      storageDir: dir,
      postAction: 'MOVE',
      moveToDirectory: '/srv/not-allowed',
      roots: { allowed: [dir], denied: [] },
    }));
    await receiver.onMessageDelivered(filePath, 1).catch(() => undefined);
    expect(await exists(filePath)).toBe(true);
  });
});

describe('DicomReceiver lifecycle', () => {
  it('stops the underlying receiver', async () => {
    const mock = makeMockReceiver();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();

    const result = await receiver.onStop();
    expect(result.ok).toBe(true);
    expect(mock.stop).toHaveBeenCalledTimes(1);
  });

  it('halts the underlying receiver', async () => {
    const mock = makeMockReceiver();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();

    const result = await receiver.onHalt();
    expect(result.ok).toBe(true);
    expect(mock.halt).toHaveBeenCalledTimes(1);
    expect(mock.stop).not.toHaveBeenCalled();
  });

  it('undeploys and nulls out references', async () => {
    const mock = makeMockReceiver();
    const receiver = new DicomReceiver(makeConfig(), makeMockFactory(mock));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();

    const result = await receiver.onUndeploy();
    expect(result.ok).toBe(true);
  });

  it('stop succeeds when receiver was never started', async () => {
    const receiver = new DicomReceiver(makeConfig());
    const result = await receiver.onStop();
    expect(result.ok).toBe(true);
  });
});
