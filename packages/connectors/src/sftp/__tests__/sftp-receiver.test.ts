import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RawMessage, DispatchResult } from '../../base.js';
import { stderr, type Result } from '@galvanigraph/core-util';
import { SftpReceiver, joinRemote, SFTP_POST_ACTION, type SftpReceiverConfig } from '../sftp-receiver.js';
import type { SftpClientFactory } from '../sftp-client.js';
import { makeMockLogger } from '../../__fixtures__/mock-logger.js';
import { LEGACY_LEDGER_NAMES, RemoteState, makeMockSftpClient, type MockFailures } from '../../__fixtures__/mock-sftp-client.js';

function makeConfig(overrides?: Partial<SftpReceiverConfig>): SftpReceiverConfig {
  return {
    host: 'sftp.hospital.org',
    port: 22,
    username: 'labuser',
    password: 'secret',
    strictHostKey: false,
    remoteDirectory: '/inbound',
    filePattern: '*.hl7',
    pollingIntervalMs: 5_000,
    afterProcessing: SFTP_POST_ACTION.DELETE,
    moveToDirectory: '',
    minFileAgeMs: 1_000,
    ignoreDot: true,
    ...overrides,
  };
}

function makeDispatcher(
  handler?: (raw: RawMessage) => DispatchResult,
): (raw: RawMessage) => Promise<Result<DispatchResult>> {
  return async (raw) => ({
    ok: true as const,
    value: handler ? handler(raw) : { messageId: 1 },
    error: null,
  });
}

function factoryFor(state: RemoteState, failures?: MockFailures): SftpClientFactory {
  return () => makeMockSftpClient(state, failures ?? {});
}

let receiver: SftpReceiver | null = null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  if (receiver) {
    await receiver.onStop();
    await receiver.onUndeploy();
    receiver = null;
  }
});

describe('joinRemote', () => {
  it('joins with a single slash', () => {
    expect(joinRemote('/inbound', 'a.hl7')).toBe('/inbound/a.hl7');
  });

  it('collapses a trailing slash on the directory', () => {
    expect(joinRemote('/inbound/', 'a.hl7')).toBe('/inbound/a.hl7');
  });
});

describe('onDeploy', () => {
  it('validates host is required', async () => {
    receiver = new SftpReceiver(makeConfig({ host: '' }), factoryFor(new RemoteState()));
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('validates port range', async () => {
    receiver = new SftpReceiver(makeConfig({ port: 0 }), factoryFor(new RemoteState()));
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('validates username is required', async () => {
    receiver = new SftpReceiver(makeConfig({ username: '' }), factoryFor(new RemoteState()));
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('fails when neither password nor privateKey is provided', async () => {
    receiver = new SftpReceiver(
      makeConfig({ password: undefined, privateKey: undefined }),
      factoryFor(new RemoteState()),
    );
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('validates remoteDirectory is required', async () => {
    receiver = new SftpReceiver(makeConfig({ remoteDirectory: '' }), factoryFor(new RemoteState()));
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('validates filePattern is required', async () => {
    receiver = new SftpReceiver(makeConfig({ filePattern: '' }), factoryFor(new RemoteState()));
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('validates polling interval minimum', async () => {
    receiver = new SftpReceiver(makeConfig({ pollingIntervalMs: 50 }), factoryFor(new RemoteState()));
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('validates moveToDirectory required when afterProcessing is MOVE', async () => {
    receiver = new SftpReceiver(
      makeConfig({ afterProcessing: SFTP_POST_ACTION.MOVE, moveToDirectory: '' }),
      factoryFor(new RemoteState()),
    );
    expect((await receiver.onDeploy()).ok).toBe(false);
  });

  it('deploys with valid config (privateKey auth)', async () => {
    receiver = new SftpReceiver(
      makeConfig({ password: undefined, privateKey: '-----BEGIN KEY-----' }),
      factoryFor(new RemoteState()),
    );
    expect((await receiver.onDeploy()).ok).toBe(true);
  });
});

describe('onStart', () => {
  it('errors if dispatcher not set', async () => {
    receiver = new SftpReceiver(makeConfig(), factoryFor(new RemoteState()));
    expect((await receiver.onStart()).ok).toBe(false);
  });

  it('connects on start', async () => {
    const state = new RemoteState();
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher());
    const result = await receiver.onStart();
    expect(result.ok).toBe(true);
    expect(state.connectCount).toBe(1);
  });
});

describe('poll cycle', () => {
  it('downloads and dispatches files matching the glob', async () => {
    const state = new RemoteState();
    const old = Date.now() - 10_000;
    state.addFile('patient.hl7', 'MSH|^~\\&|A', old);
    state.addFile('data.txt', 'ignore', old);
    state.addFile('lab.hl7', 'MSH|^~\\&|B', old);

    const captured: RawMessage[] = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { captured.push(raw); return { messageId: captured.length }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(captured).toHaveLength(2);
    const names = captured.map((r) => r.sourceMap['originalFilename']);
    expect(names).toEqual(['lab.hl7', 'patient.hl7']); // sorted by name
    expect(captured[0]!.content).toBe('MSH|^~\\&|B');
  });

  it('skips files younger than minFileAgeMs (still being written)', async () => {
    const state = new RemoteState();
    const pollTime = Date.now() + 5_000;
    state.addFile('old.hl7', 'aged', pollTime - 5_000);
    state.addFile('fresh.hl7', 'writing', pollTime - 200);

    const captured: RawMessage[] = [];
    receiver = new SftpReceiver(makeConfig({ minFileAgeMs: 1_000 }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { captured.push(raw); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(captured).toHaveLength(1);
    expect(captured[0]!.sourceMap['originalFilename']).toBe('old.hl7');
  });

  it('never dispatches the quarantine ledger sidecar', async () => {
    const state = new RemoteState();
    state.ledger = '[]';
    state.addFile('a.hl7', 'X', Date.now() - 10_000);

    const captured: RawMessage[] = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { captured.push(raw); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(captured).toHaveLength(1);
    expect(captured[0]!.sourceMap['originalFilename']).toBe('a.hl7');
  });

  it('populates sourceMap with file metadata', async () => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    state.addFile('patient.hl7', 'MSH', mtime);

    let capturedRaw: RawMessage | null = null;
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { capturedRaw = raw; return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(capturedRaw).not.toBeNull();
    expect(capturedRaw!.sourceMap['originalFilename']).toBe('patient.hl7');
    expect(capturedRaw!.sourceMap['remoteDirectory']).toBe('/inbound');
    expect(capturedRaw!.sourceMap['lastModified']).toBe(mtime);
  });
});

describe('post-processing', () => {
  it('deletes the file when afterProcessing is DELETE', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    receiver = new SftpReceiver(makeConfig({ afterProcessing: SFTP_POST_ACTION.DELETE }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(state.deleted).toContain('a.hl7');
    expect(state.files.has('a.hl7')).toBe(false);
  });

  it('moves the file when afterProcessing is MOVE', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    receiver = new SftpReceiver(
      makeConfig({ afterProcessing: SFTP_POST_ACTION.MOVE, moveToDirectory: '/processed' }),
      factoryFor(state),
    );
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(state.mkdirs).toContain('/processed');
    expect(state.renamed).toContainEqual(['/inbound/a.hl7', '/processed/a.hl7']);
  });

  it('leaves the file when afterProcessing is NONE', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    receiver = new SftpReceiver(makeConfig({ afterProcessing: SFTP_POST_ACTION.NONE }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(state.deleted).toHaveLength(0);
    expect(state.renamed).toHaveLength(0);
    expect(state.files.has('a.hl7')).toBe(true);
  });

  it('does not post-process when dispatch fails', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    const failDispatcher = async (): Promise<Result<DispatchResult>> => ({
      ok: false as const,
      value: null,
      error: stderr({ name: 'Error', code: 'DISPATCH_FAILED', message: 'dispatch failed' }),
    });
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(failDispatcher);
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(state.deleted).toHaveLength(0);
    expect(state.files.has('a.hl7')).toBe(true);
  });
});

describe('durable quarantine', () => {
  it('quarantines a file whose post-action fails and does not re-dispatch it', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();

    let dispatchCount = 0;
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, { delete: true }), logger);
    receiver.setDispatcher(makeDispatcher(() => { dispatchCount++; return { messageId: dispatchCount }; }));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatchCount).toBe(1);
    expect(errors.some((e) => e.msg.includes('quarantining'))).toBe(true);
  });

  it('persists the quarantine to the remote sidecar ledger', async () => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    state.addFile('a.hl7', 'X', mtime);
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, { delete: true }));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(state.ledger).not.toBeNull();
    expect(state.ledger!).toContain(`a.hl7:${String(mtime)}`);
  });

  it('durable quarantine survives a restart: a new receiver loads the ledger and does not re-dispatch', async () => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    state.addFile('a.hl7', 'X', mtime);
    state.ledger = JSON.stringify([`a.hl7:${String(mtime)}`]);

    let dispatchCount = 0;
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher(() => { dispatchCount++; return { messageId: dispatchCount }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatchCount).toBe(0);
  });

  it.each([
    ['cannot be reached', { connect: true }],
    ['drops the connection before the first listing', { get: true, list: true }],
  ])('honours the ledger when the server %s at the start', async (_what, away) => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    state.addFile('a.hl7', 'X', mtime);
    state.addFile('b.hl7', 'Y', mtime);
    state.ledger = JSON.stringify([`a.hl7:${String(mtime)}`]);
    const failures: MockFailures = { ...away };
    const seen: string[] = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, failures));
    receiver.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: seen.length }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toEqual([]);

    Object.assign(failures, { connect: false, get: false, list: false });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(seen).toContain('Y');
    expect(seen).not.toContain('X');
  });

  it.each([
    ['cannot be looked at', { statOf: '.galvanigraph-quarantine.json' }, {}],
    ['under an earlier name cannot be looked at', { statOf: '.mirthless-quarantine.json' }, {}],
    ['cannot be downloaded', { get: true }, {}],
    ['cannot be parsed', {}, { ledger: '["a.hl7:' }],
  ])('takes no file while a ledger %s, says so at each poll, and goes on once it can be read', async (_what, broken, content) => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    const whole = JSON.stringify([`a.hl7:${String(mtime)}`]);
    state.addFile('a.hl7', 'X', mtime);
    state.addFile('b.hl7', 'Y', mtime);
    Object.assign(state, { ledger: whole, ...content });
    const failures: MockFailures = { ...broken };
    const seen: string[] = [];
    const health: Array<string | null> = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, failures), makeMockLogger().logger);
    receiver.setHealthHandler((failure) => { health.push(failure?.message ?? null); });
    receiver.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: seen.length }; }));
    expect((await receiver.onStart()).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(600_000);

    expect(seen).toEqual([]);
    expect(health.length).toBeGreaterThan(3);
    for (const failure of health) expect(failure).toContain('quarantine.json');

    state.ledger = whole;
    Object.assign(failures, { statOf: undefined, get: false });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(seen).toEqual(['Y']);
    expect(health.at(-1)).toBeNull();
  });

  it('logs a ledger that cannot be written and still skips the file this session', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();

    let dispatchCount = 0;
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, { delete: true, put: true }), logger);
    receiver.setDispatcher(makeDispatcher(() => { dispatchCount++; return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(dispatchCount).toBe(1);
    expect(state.ledger).toBeNull();
    const persistErrors = errors.filter((e) => e.msg === 'Failed to persist quarantine ledger; quarantine will not survive a restart');
    expect(persistErrors).toHaveLength(1);
    expect(persistErrors[0]!.obj['file']).toBe('/inbound/.galvanigraph-quarantine.json');
  });

  it('looks for the ledger until the folder shows a file: storage that is not there yet looks empty', async () => {
    const state = new RemoteState();
    const seen: string[] = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: seen.length }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(10_000);

    const mtime = Date.now() - 10_000;
    state.addFile('a.hl7', 'X', mtime);
    state.addFile('b.hl7', 'Y', mtime);
    state.ledger = JSON.stringify([`a.hl7:${String(mtime)}`]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(seen).toEqual(['Y']);
  });

  it.each(LEGACY_LEDGER_NAMES)('honours the pre-rename ledger %s: a key quarantined there is not re-dispatched', async (legacy) => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    state.addFile('a.hl7', 'X', mtime);
    state.legacyLedgers.set(legacy, JSON.stringify([`a.hl7:${String(mtime)}`]));

    let dispatchCount = 0;
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher(() => { dispatchCount++; return { messageId: dispatchCount }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatchCount).toBe(0);
  });

  it('merges both legacy ledgers and the current one, and writes the union to the current ledger only', async () => {
    const state = new RemoteState();
    const mtime = Date.now() - 10_000;
    for (const name of ['a.hl7', 'b.hl7', 'c.hl7', 'd.hl7']) state.addFile(name, 'X', mtime);
    state.legacyLedgers.set('.mirthless-quarantine.json', JSON.stringify([`a.hl7:${String(mtime)}`]));
    state.legacyLedgers.set('.galvaniflow-quarantine.json', JSON.stringify([`b.hl7:${String(mtime)}`]));
    state.ledger = JSON.stringify([`c.hl7:${String(mtime)}`]);
    const legacyBefore = new Map(state.legacyLedgers);

    const captured: RawMessage[] = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, { delete: true }));
    receiver.setDispatcher(makeDispatcher((raw) => { captured.push(raw); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(captured.map((r) => r.sourceMap['originalFilename'])).toEqual(['d.hl7']);
    const written = JSON.parse(state.ledger) as string[];
    expect([...written].sort()).toEqual(['a.hl7', 'b.hl7', 'c.hl7', 'd.hl7'].map((n) => `${n}:${String(mtime)}`));
    expect(state.legacyLedgers).toEqual(legacyBefore);
  });

  it('never dispatches a legacy ledger sidecar even when the pattern matches it', async () => {
    const state = new RemoteState();
    for (const name of LEGACY_LEDGER_NAMES) state.legacyLedgers.set(name, '[]');
    state.addFile('a.hl7', 'X', Date.now() - 10_000);

    const captured: RawMessage[] = [];
    // ignoreDot off, so the ledger rule (not the dotfile rule) is what keeps it out.
    receiver = new SftpReceiver(makeConfig({ filePattern: '*', ignoreDot: false }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { captured.push(raw); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(captured.map((r) => r.sourceMap['originalFilename'])).toEqual(['a.hl7']);
  });
});

describe('file names a Mirth File Reader leaves alone (#244)', () => {
  async function pollOnce(
    names: readonly string[],
    overrides?: Partial<SftpReceiverConfig>,
  ): Promise<{ dispatched: string[]; deleted: string[] }> {
    const state = new RemoteState();
    for (const name of names) state.addFile(name, 'MSH|^~\\&|X', Date.now() - 10_000);
    const dispatched: string[] = [];
    receiver = new SftpReceiver(makeConfig({ afterProcessing: SFTP_POST_ACTION.DELETE, ...overrides }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { dispatched.push(String(raw.sourceMap['originalFilename'])); return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    return { dispatched, deleted: [...state.deleted] };
  }

  it('neither reads nor deletes a dotfile by default, even when the pattern matches it', async () => {
    const { dispatched, deleted } = await pollOnce(['.lock', 'a.hl7'], { filePattern: '*' });
    expect(dispatched).toEqual(['a.hl7']);
    expect(deleted).toEqual(['a.hl7']);
  });

  it('reads a dotfile when ignoreDot is off', async () => {
    const { dispatched } = await pollOnce(['.lock', 'a.hl7'], { filePattern: '*', ignoreDot: false });
    expect(dispatched).toEqual(['.lock', 'a.hl7']);
  });

  it('neither reads nor deletes a file whose name differs from the pattern only in case', async () => {
    const { dispatched, deleted } = await pollOnce(['A.HL7', 'b.hl7'], { filePattern: '*.hl7' });
    expect(dispatched).toEqual(['b.hl7']);
    expect(deleted).toEqual(['b.hl7']);
  });
});

describe('connection loss', () => {
  it('logs the poll-cycle failure when a new connection fails too, and reconnects on the next cycle', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();

    let clientIdx = 0;
    const factory: SftpClientFactory = () => {
      clientIdx++;
      return makeMockSftpClient(state, clientIdx <= 2 ? { list: true } : {});
    };

    const captured: RawMessage[] = [];
    receiver = new SftpReceiver(makeConfig(), factory, logger);
    receiver.setDispatcher(makeDispatcher((raw) => { captured.push(raw); return { messageId: 1 }; }));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(captured).toHaveLength(0);
    expect(errors.some((e) => e.msg.includes('poll cycle failed'))).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(captured).toHaveLength(1);
  });
});

describe('lifecycle', () => {
  it('stops and clears the interval and disconnects', async () => {
    const state = new RemoteState();
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    expect((await receiver.onStop()).ok).toBe(true);
    expect(state.endCount).toBeGreaterThanOrEqual(1);
    receiver = null;
  });

  it('halt clears the interval', async () => {
    const state = new RemoteState();
    receiver = new SftpReceiver(makeConfig(), factoryFor(state));
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();
    expect((await receiver.onHalt()).ok).toBe(true);
    receiver = null;
  });
});

describe('SftpReceiver when the pipeline recorded an error', () => {
  it('keeps the file and does not read it again', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    let dispatches = 0;
    receiver = new SftpReceiver(makeConfig({ afterProcessing: SFTP_POST_ACTION.DELETE }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher(() => { dispatches += 1; return { messageId: 3, status: 'ERROR' }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(15_000);

    expect(state.deleted).toHaveLength(0);
    expect(state.files.has('a.hl7')).toBe(true);
    expect(dispatches).toBe(1);
  });
});

describe('robustness', () => {
  it('refuses to deploy with a charset it cannot decode', async () => {
    receiver = new SftpReceiver(makeConfig({ charset: 'klingon' }), factoryFor(new RemoteState()));
    const result = await receiver.onDeploy();
    expect(result.ok).toBe(false);
  });

  it('decodes files in the configured charset', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'x', Date.now() - 10_000);
    state.files.get('a.hl7')!.bytes = Buffer.from('PID|1||Müller', 'latin1');
    const seen: string[] = [];
    receiver = new SftpReceiver(makeConfig({ charset: 'ISO-8859-1' }), factoryFor(state));
    receiver.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: 1 }; }));
    expect((await receiver.onDeploy()).ok).toBe(true);
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(seen).toEqual(['PID|1||Müller']);
  });

  it('sends on a file with bytes that are not in its charset, says so in the source map and the log, and settles it as usual (#415)', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'x', Date.now() - 10_000);
    state.files.get('a.hl7')!.bytes = Buffer.from('PID|1||M\u00fcller', 'latin1');
    const log = makeMockLogger();
    const seen: RawMessage[] = [];
    receiver = new SftpReceiver(makeConfig({ afterProcessing: SFTP_POST_ACTION.DELETE }), factoryFor(state), log.logger);
    receiver.setDispatcher(makeDispatcher((raw) => { seen.push(raw); return { messageId: 1 }; }));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(seen).toMatchObject([{ content: 'PID|1||M\ufffdller', sourceMap: { originalFilename: 'a.hl7', charsetError: expect.stringContaining('not valid UTF-8') as string } }]);
    expect(log.warnings).toEqual([{ obj: { file: expect.stringContaining('a.hl7') as string }, msg: expect.stringContaining('charsetError') as string }]);
    expect(state.deleted).toHaveLength(1);
  });

  it('keeps going when one file cannot be downloaded', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    state.addFile('b.hl7', 'B', Date.now() - 10_000);
    state.addFile('c.hl7', 'C', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();
    const seen: string[] = [];
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, { getNames: ['b.hl7'] }), logger);
    receiver.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: 1 }; }));
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(seen).toEqual(['A', 'C']);
    expect(errors.some((e) => e.msg.includes('could not be processed'))).toBe(true);
    expect(state.files.has('b.hl7')).toBe(true);
  });

  it('takes no more files once it is stopped during a poll', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    state.addFile('b.hl7', 'B', Date.now() - 10_000);
    const seen: string[] = [];
    const r = new SftpReceiver(makeConfig(), factoryFor(state));
    let stopping: Promise<unknown> | null = null;
    r.setDispatcher(async (raw) => {
      seen.push(raw.content);
      stopping ??= r.onStop();
      return { ok: true as const, value: { messageId: 1 }, error: null };
    });
    await r.onStart();

    await vi.advanceTimersByTimeAsync(5_000);
    await stopping;

    expect(seen).toEqual(['A']);
    expect(state.deleted).toEqual(['a.hl7']);
    expect(state.endCount).toBe(1);
  });

  it.each([['onStop', 1, 0], ['onHalt', 0, 1]] as const)('does not wait for a file still being downloaded, or take it, on %s', async (how, ends, destroys) => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();
    let downloaded = (): void => undefined;
    const factory: SftpClientFactory = () => {
      const client = makeMockSftpClient(state);
      return {
        ...client,
        get: (remotePath) => new Promise((resolve) => { downloaded = (): void => { resolve(client.get(remotePath)); }; }),
      };
    };
    const seen: string[] = [];
    const r = new SftpReceiver(makeConfig(), factory, logger);
    r.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: 1 }; }));
    await r.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect((await r[how]()).ok).toBe(true);
    expect([state.endCount, state.destroyCount]).toEqual([ends, destroys]);
    downloaded();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toEqual([]);
    expect(state.files.has('a.hl7')).toBe(true);
    expect(errors).toEqual([]);
  });

  it('a stop waits for a file that was downloaded and not dispatched yet, and it is processed', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    let checkAgain = (): void => undefined;
    let looks = 0;
    const factory: SftpClientFactory = () => {
      const client = makeMockSftpClient(state);
      return {
        ...client,
        stat: async (remotePath) => {
          if (remotePath.endsWith('.hl7') && ++looks === 2) await new Promise<void>((resolve) => { checkAgain = resolve; });
          return client.stat(remotePath);
        },
      };
    };
    const seen: string[] = [];
    const r = new SftpReceiver(makeConfig(), factory);
    r.setDispatcher(makeDispatcher((raw) => { seen.push(raw.content); return { messageId: 1 }; }));
    await r.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(looks).toBe(2);

    const stopped = r.onStop();
    await vi.advanceTimersByTimeAsync(10);
    expect(state.endCount).toBe(0);
    checkAgain();
    await stopped;
    expect(seen).toEqual(['A']);
    expect(state.deleted).toEqual(['a.hl7']);
    expect(state.endCount).toBe(1);
  });

  it('a halt with no file in the pipeline closes the connection at once, also after one was processed', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    const r = new SftpReceiver(makeConfig(), factoryFor(state));
    r.setDispatcher(makeDispatcher());
    await r.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.deleted).toEqual(['a.hl7']);
    await r.onHalt();
    expect([state.endCount, state.destroyCount]).toEqual([0, 1]);
  });

  it('says nothing of a file whose download a stop cut off', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();
    let cutOff = (): void => undefined;
    const factory: SftpClientFactory = () => ({
      ...makeMockSftpClient(state),
      get: () => new Promise((_resolve, reject) => { cutOff = (): void => { reject(new Error('No response from server')); }; }),
    });
    const r = new SftpReceiver(makeConfig(), factory, logger);
    r.setDispatcher(makeDispatcher());
    await r.onStart();
    await vi.advanceTimersByTimeAsync(5_000);
    await r.onStop();
    cutOff();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(errors).toEqual([]);
  });

  it('says so when the connection is gone before the quarantine can be written', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'A', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();
    receiver = new SftpReceiver(makeConfig(), () => {
      const client = makeMockSftpClient(state);
      let alive = true;
      const whileAlive = <A extends unknown[], T>(f: (...args: A) => Promise<T>) => async (...args: A): Promise<T> => {
        if (!alive) throw new Error('No SFTP connection available');
        return f(...args);
      };
      return {
        ...client,
        get: async (remotePath) => { const data = await client.get(remotePath); alive = !remotePath.endsWith('a.hl7'); return data; },
        stat: async (remotePath) => { const before = alive; alive = true; const v = await client.stat(remotePath); alive = before; return v; },
        delete: whileAlive(client.delete),
        put: whileAlive(client.put),
      };
    }, logger);
    let dispatches = 0;
    receiver.setDispatcher(makeDispatcher(() => { dispatches++; return { messageId: 1 }; }));
    await receiver.onStart();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(dispatches).toBe(1);
    expect(errors.map((e) => e.msg)).toEqual([
      'Failed to persist quarantine ledger; quarantine will not survive a restart',
      'Post-action failed after successful dispatch; quarantining file',
    ]);
  });

  it('reports a quarantined file once, not on every poll', async () => {
    const state = new RemoteState();
    state.addFile('a.hl7', 'X', Date.now() - 10_000);
    const { logger, errors } = makeMockLogger();
    receiver = new SftpReceiver(makeConfig(), factoryFor(state, { delete: true }), logger);
    receiver.setDispatcher(makeDispatcher());
    await receiver.onStart();

    await vi.advanceTimersByTimeAsync(20_000);

    expect(errors.filter((e) => e.msg.includes('skipping to avoid duplicate delivery'))).toHaveLength(1);
  });
});
