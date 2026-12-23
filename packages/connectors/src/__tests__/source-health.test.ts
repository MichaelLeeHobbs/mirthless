// Every source that polls, or that keeps a connection to a partner, says when that fails and when it works again (#417).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Result } from '@galvanigraph/core-util';
import { SOURCE_CONNECTOR_TYPES, type SourceConnectorType } from '@galvanigraph/core-models';
import type { DispatchResult, SourceConnectorRuntime } from '../base.js';
import { AmqpReceiver } from '../amqp/amqp-receiver.js';
import { DatabaseReceiver, UPDATE_MODE, ROW_FORMAT } from '../database/database-receiver.js';
import type { DatabasePool } from '../database/connection-pool.js';
import { DicomReceiver, DICOM_DISPATCH_MODE, DICOM_POST_ACTION, type DcmtkReceiver } from '../dicom/dicom-receiver.js';
import { EmailReceiver, EMAIL_POST_ACTION, EMAIL_PROTOCOL } from '../email/email-receiver.js';
import type { ImapClient } from '../email/imap-client.js';
import { FileReceiver, FILE_POST_ACTION, FILE_SORT_BY } from '../file/file-receiver.js';
import { JavaScriptReceiver } from '../javascript/javascript-receiver.js';
import { KafkaReceiver } from '../kafka/kafka-receiver.js';
import { SftpReceiver, SFTP_POST_ACTION } from '../sftp/sftp-receiver.js';
import { FakeAmqpQueue } from '../__fixtures__/fake-amqp.js';
import { FakeKafkaTopic } from '../__fixtures__/fake-kafka.js';
import { makeMockLogger } from '../__fixtures__/mock-logger.js';
import { makeMockSftpClient, RemoteState, type MockFailures } from '../__fixtures__/mock-sftp-client.js';
import type { SftpClient } from '../sftp/sftp-client.js';

/** A source whose partner a test takes away and gives back. */
interface Partner {
  readonly source: SourceConnectorRuntime;
  down(): void | Promise<void>;
  up(): void | Promise<void>;
  /** Makes the polls that come now wait, where the partner is a fake. */
  hold?(): HeldPolls;
  /** In the text of the failure. */
  readonly reason: string;
}

interface HeldPolls {
  /** How many wait. */
  waiting(): number;
  /** They fail, and later ones go on. */
  fail(): void;
}

class Gate {
  private held: Promise<void> = Promise.resolve();
  private waiting = 0;

  hold(): HeldPolls {
    let reject: (reason: Error) => void = () => undefined;
    this.waiting = 0;
    this.held = new Promise((_resolve, fail) => { reject = fail; });
    this.held.catch(() => undefined);
    return {
      waiting: () => this.waiting,
      fail: () => {
        reject(new Error('a held poll failed'));
        this.held = Promise.resolve();
      },
    };
  }

  passed(): Promise<void> {
    this.waiting += 1;
    return this.held;
  }
}

const OK = { ok: true, value: undefined, error: null } as const;
const { logger } = makeMockLogger();
const folders: string[] = [];

async function folder(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'source-health-'));
  folders.push(dir);
  return path.join(dir, 'in');
}

const anywhereTemporary = { allowed: [os.tmpdir()], denied: [] };

function failed(message: string): Result<never> {
  return { ok: false, value: null, error: new Error(message) } as unknown as Result<never>;
}

async function file(intervalMs = 100): Promise<Partner> {
  const directory = await folder();
  const source = new FileReceiver({
    directory, fileFilter: '*', pollingIntervalMs: intervalMs, sortBy: FILE_SORT_BY.NAME, charset: 'utf-8', binary: false, checkFileAge: false,
    fileAgeMs: 0, ignoreDot: true, postAction: FILE_POST_ACTION.DELETE, moveToDirectory: '', roots: anywhereTemporary,
  }, logger);
  return { source, reason: 'ENOENT', up: async () => { await fs.mkdir(directory); }, down: async () => { await fs.rm(directory, { recursive: true, force: true }); } };
}

function sftp(intervalMs = 100): Partner {
  const failures: MockFailures = {};
  const gate = new Gate();
  const state = new RemoteState();
  const client = (): SftpClient => {
    const mock = makeMockSftpClient(state, failures);
    return { ...mock, list: async (dir) => { await gate.passed(); return mock.list(dir); } };
  };
  const source = new SftpReceiver({
    host: 'sftp.test', port: 22, strictHostKey: false, username: 'u', password: 'p', remoteDirectory: '/in', filePattern: '*', pollingIntervalMs: intervalMs,
    ignoreDot: true, minFileAgeMs: 0, afterProcessing: SFTP_POST_ACTION.NONE, moveToDirectory: '',
  }, client, logger);
  return { source, reason: 'SFTP connect refused', down: () => { failures.list = true; failures.connect = true; }, up: () => { failures.list = false; failures.connect = false; }, hold: () => gate.hold() };
}

function email(intervalMs = 1_000): Partner {
  let down = false;
  const gate = new Gate();
  const client: ImapClient = {
    connect: async () => { if (down) throw new Error('IMAP gone'); }, markRead: async () => undefined, mark: async () => true, destroy: () => undefined, moveMessage: async () => undefined,
    deleteMessage: async () => undefined, disconnect: async () => undefined,
    listUnread: async () => { await gate.passed(); if (down) throw new Error('IMAP gone'); return { uidValidity: '1', emails: [] }; },
    readHead: async () => null,
    read: async () => null,
  };
  const source = new EmailReceiver({
    host: 'mail.test', port: 993, secure: true, requireTLS: false, username: 'u', password: 'p', protocol: EMAIL_PROTOCOL.IMAP, folder: 'INBOX',
    pollingIntervalMs: intervalMs, postAction: EMAIL_POST_ACTION.MARK_READ, moveToFolder: '', subjectFilter: '',
  }, () => client, logger);
  return { source, reason: 'IMAP gone', down: () => { down = true; }, up: () => { down = false; }, hold: () => gate.hold() };
}

function database(updateMode: typeof UPDATE_MODE[keyof typeof UPDATE_MODE], intervalMs = 100): Partner {
  let down = false;
  const gate = new Gate();
  const rows = async (): Promise<Result<never>> => {
    if (down || !(await gate.passed().then(() => true, () => false))) return failed('database gone');
    return { ok: true, value: { rows: [], rowCount: 0 }, error: null } as never;
  };
  const taken = async (): Promise<Result<unknown>> => { const result = await rows(); return result.ok ? { ...result, value: [] } : result; };
  const pool = { create: async () => (down ? failed('database gone') : OK), destroy: async () => OK, query: rows, firstReadOnly: taken, transaction: taken } as unknown as DatabasePool;
  const source = new DatabaseReceiver({
    host: 'db.test', port: 5432, database: 'd', username: 'u', password: 'p', selectQuery: 'SELECT 1', updateQuery: 'UPDATE t', updateMode,
    pollingIntervalMs: intervalMs, rowFormat: ROW_FORMAT.JSON,
  }, pool, logger);
  return { source, reason: 'database gone', down: () => { down = true; }, up: () => { down = false; }, hold: () => gate.hold() };
}

function javascript(): Partner {
  let down = false;
  const gate = new Gate();
  const source = new JavaScriptReceiver({ script: 'return [];', pollingIntervalMs: 100 }, logger);
  source.setScriptRunner(async () => {
    if (down || !(await gate.passed().then(() => true, () => false))) return failed('vault sealed');
    return { ok: true, value: [], error: null };
  });
  return { source, reason: 'vault sealed', down: () => { down = true; }, up: () => { down = false; }, hold: () => gate.hold() };
}

function kafka(retryMs = 10): Partner {
  const topic = new FakeKafkaTopic();
  const source = new KafkaReceiver({ brokers: 'b:9092', topic: 't', groupId: 'g', startFrom: 'EARLIEST', clientId: '', saslMechanism: 'NONE', saslUsername: '', saslPassword: '' }, topic.subscribe, logger, retryMs);
  return { source, reason: 'broker', down: () => { topic.failSubscribes = Infinity; topic.disconnect(); }, up: () => { topic.failSubscribes = 0; } };
}

function amqp(retryMs = 10): Partner {
  const queue = new FakeAmqpQueue();
  const source = new AmqpReceiver({ host: 'mq.test', port: 5672, vhost: '/', username: '', password: '', queue: 'q' }, queue.consume, logger, retryMs);
  return { source, reason: 'broker', down: () => { queue.failConnects = Infinity; queue.disconnect(); }, up: () => { queue.failConnects = 0; } };
}

async function dicom(): Promise<Partner> {
  const storageDir = await folder();
  const receiver = { onEvent: () => undefined, onFileReceived: () => undefined, onAssociationComplete: () => undefined, start: async () => OK, stop: async () => OK } as unknown as DcmtkReceiver;
  const source = new DicomReceiver({
    port: 11112, storageDir, aeTitle: 'TEST', connectionTimeoutMs: 1_000, maxInstanceBytes: 1_000_000, dispatchMode: DICOM_DISPATCH_MODE.PER_ASSOCIATION,
    postAction: DICOM_POST_ACTION.NONE, moveToDirectory: '', channelId: 'c1', roots: anywhereTemporary,
  }, () => ({ ok: true, value: receiver, error: null }), 50);
  // A missing folder is an empty list; a file in its place cannot be listed.
  const lists = path.join(storageDir, '.galvanigraph-pending', 'c1');
  return {
    source, reason: 'ENOTDIR', up: async () => { await fs.rm(lists, { force: true }); },
    down: async () => { await fs.mkdir(path.dirname(lists), { recursive: true }); await fs.writeFile(lists, ''); },
  };
}

const PARTNERS: Readonly<Partial<Record<SourceConnectorType, ReadonlyArray<readonly [string, () => Partner | Promise<Partner>]>>>> = {
  FILE: [['FILE', file]],
  SFTP: [['SFTP', sftp]],
  EMAIL: [['EMAIL', email]],
  DATABASE: [['DATABASE, without marking rows', () => database(UPDATE_MODE.NEVER)], ['DATABASE, marking rows', () => database(UPDATE_MODE.ALWAYS)]],
  JAVASCRIPT: [['JAVASCRIPT', javascript]],
  KAFKA: [['KAFKA', kafka]],
  AMQP: [['AMQP', amqp]],
  DICOM: [['DICOM', dicom]],
};

/** Their partners connect to them, so there is nothing to poll or lose: a silent one is for a NO_MESSAGES alert. */
const LISTENERS: readonly SourceConnectorType[] = ['TCP_MLLP', 'HTTP', 'CHANNEL'];

const dispatcher = async (): Promise<Result<DispatchResult>> => ({ ok: true, value: { messageId: 1 }, error: null });

/** Generous, so a loaded machine cannot fail a wait that would succeed. */
const WAIT = { timeout: 10_000, interval: 10 };

async function started(make: () => Partner | Promise<Partner>, partnerIs: 'up' | 'down' = 'up'): Promise<Partner & { readonly seen: Array<Error | null> }> {
  const partner = await make();
  const seen: Array<Error | null> = [];
  await partner[partnerIs]();
  partner.source.setDispatcher(dispatcher);
  partner.source.setHealthHandler?.((failure) => { seen.push(failure); });
  expect(await partner.source.onStart()).toMatchObject({ ok: true });
  return { ...partner, seen };
}

afterEach(async () => {
  for (const dir of folders.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

it('covers every source type', () => {
  expect([...Object.keys(PARTNERS), ...LISTENERS].sort()).toEqual([...SOURCE_CONNECTOR_TYPES].sort());
});

describe.each(Object.values(PARTNERS).flat())('a %s source', (_name, make) => {
  it('says that its partner is gone, at each attempt, and that it is back', async () => {
    const { source, seen, down, up, reason } = await started(make);

    await down();
    await vi.waitFor(() => { expect(seen.filter((failure) => failure !== null).length).toBeGreaterThanOrEqual(2); }, WAIT);
    expect(seen.find((failure) => failure !== null)?.message).toContain(reason);

    await up();
    await vi.waitFor(() => { expect(seen.at(-1)).toBeNull(); }, WAIT);
    await source.onStop();
  });

  it('says nothing of the connection it closes when it is stopped', async () => {
    const { source, seen } = await started(make);
    await vi.waitFor(() => { expect(seen.length).toBeGreaterThan(0); }, WAIT);

    await source.onStop();

    expect(seen.filter((failure) => failure !== null)).toEqual([]);
  });
});

const HOUR_MS = 3_600_000;

/** Those that open a connection, or a directory, of their partner's (CPI-LIF-10), at an interval. */
const CALLERS: ReadonlyArray<readonly [string, (intervalMs: number) => Partner | Promise<Partner>]> = [
  ['FILE', file], ['SFTP', sftp], ['EMAIL', email], ['DATABASE', (ms) => database(UPDATE_MODE.NEVER, ms)], ['KAFKA', kafka], ['AMQP', amqp],
];

describe.each(CALLERS)('a %s source whose partner is away when it starts', (_name, make) => {
  it('starts, and says so at once', async () => {
    const { source, seen, reason } = await started(() => make(HOUR_MS), 'down');

    await vi.waitFor(() => { expect(seen).toHaveLength(1); }, WAIT);
    expect(seen[0]?.message).toContain(reason);
    await source.onStop();
  });

  it('works once the partner is there', async () => {
    const { source, seen, up } = await started(() => make(10), 'down');
    await vi.waitFor(() => { expect(seen.length).toBeGreaterThan(0); }, WAIT);

    await up();

    await vi.waitFor(() => { expect(seen.at(-1)).toBeNull(); }, WAIT);
    await source.onStop();
  });
});

// A fake clock does not wait for a real directory, so FILE has a test of its own.
describe.each(CALLERS.filter(([name]) => name !== 'FILE'))('a %s source whose partner stays away', (_name, make) => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('tries again after a wait that grows to a minute, and from the start once it has worked', async () => {
    const { source, seen, up, down } = await started(() => make(1_000), 'down');

    // After 1, 3, 7, 15, 31 and 63 seconds, then each minute.
    await vi.advanceTimersByTimeAsync(63_500);
    expect(seen).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(seen).toHaveLength(11);

    await up();
    await vi.advanceTimersByTimeAsync(61_000);
    expect(seen.at(-1)).toBeNull();
    const worked = seen.length;
    await down();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(seen.slice(worked).filter((failure) => failure !== null).length).toBeGreaterThanOrEqual(3);
    await source.onStop();
  });
});

it('a FILE source whose directory stays away tries again after a wait that grows', async () => {
  const { source, seen } = await started(() => file(5), 'down');

  await new Promise((resolve) => { setTimeout(resolve, 300); });
  await source.onStop();

  // After 5, 15, 35, 75 and 155 ms; every 5 ms would be 60.
  expect(seen.length).toBeLessThan(12);
});

// The engine does not know of a pause: the run goes on, and only the source can tell.
const HELD = Object.values(PARTNERS).flat().filter(([name]) => !['FILE', 'KAFKA', 'AMQP', 'DICOM'].includes(name));

describe.each(HELD)('a %s source with a poll under way', (name, make) => {
  /** Started, with a poll that waits. */
  async function polling(): Promise<Awaited<ReturnType<typeof started>> & HeldPolls> {
    const partner = await started(make);
    await vi.waitFor(() => { expect(partner.seen.length).toBeGreaterThan(0); }, WAIT);
    const held = partner.hold!();
    await vi.waitFor(() => { expect(held.waiting()).toBeGreaterThan(0); }, WAIT);
    return { ...partner, ...held };
  }

  it.each(['onStop', 'onHalt'] as const)('says nothing of that poll after %s', async (end) => {
    const { source, seen, fail } = await polling();
    const before = seen.length;

    const ending = source[end]();
    fail();
    await ending;
    // A poll that a halt does not wait for has nothing left but to report.
    await new Promise((resolve) => { setTimeout(resolve, 50); });

    expect(seen.slice(before).filter((failure) => failure !== null)).toEqual([]);
  });

  // A script has no partner to connect to.
  it.skipIf(name === 'JAVASCRIPT')('says at once that its partner is away when it is started again meanwhile', async () => {
    const { source, seen, down, reason, waiting, fail } = await polling();
    await source.onHalt();
    const before = seen.length;
    await down();

    expect(await source.onStart()).toMatchObject({ ok: true });

    await vi.waitFor(() => { expect(seen.slice(before).at(0)?.message).toContain(reason); }, WAIT);
    expect(waiting()).toBe(1);
    fail();
    await source.onStop();
  });

  it('says nothing of it after a halt and a start', async () => {
    const { source, seen, fail } = await polling();

    await source.onHalt();
    const starting = source.onStart();
    fail();
    await starting;
    const restarted = seen.length;
    await vi.waitFor(() => { expect(seen.length).toBeGreaterThan(restarted + 1); }, WAIT);
    await source.onStop();

    expect(seen.filter((failure) => failure !== null)).toEqual([]);
  });
});

describe('an EMAIL source whose server closed the connection it kept', () => {
  it('reads the folder on a new connection at the same poll, and says nothing', async () => {
    let connections = 0;
    const seen: Array<Error | null> = [];
    const source = new EmailReceiver({
      host: 'mail.test', port: 993, secure: true, requireTLS: false, username: 'u', password: 'p', protocol: EMAIL_PROTOCOL.IMAP, folder: 'INBOX',
      pollingIntervalMs: 1_000, postAction: EMAIL_POST_ACTION.MARK_READ, moveToFolder: '', subjectFilter: '',
    }, () => {
      connections += 1;
      let reads = 0;
      // Each connection is closed by the server after its first reading.
      return {
        connect: async () => undefined, markRead: async () => undefined, mark: async () => true, moveMessage: async () => undefined,
        deleteMessage: async () => undefined, disconnect: async () => undefined, destroy: () => undefined,
        listUnread: async () => { reads += 1; if (reads > 1) throw new Error('connection closed'); return { uidValidity: '1', emails: [] }; },
        readHead: async () => null,
        read: async () => null,
      };
    }, logger);
    source.setDispatcher(dispatcher);
    source.setHealthHandler((failure) => { seen.push(failure); });
    await source.onStart();

    await vi.waitFor(() => { expect(connections).toBeGreaterThanOrEqual(3); }, WAIT);
    await source.onStop();

    expect(seen.filter((failure) => failure !== null)).toEqual([]);
  });
});

describe('a SFTP source whose server closed the connection it kept', () => {
  it('reads the directory on a new connection at the same poll, and says nothing', async () => {
    const state = new RemoteState();
    let connections = 0;
    const seen: Array<Error | null> = [];
    const source = new SftpReceiver({
      host: 'sftp.test', port: 22, strictHostKey: false, username: 'u', password: 'p', remoteDirectory: '/in', filePattern: '*', pollingIntervalMs: 100,
      ignoreDot: true, minFileAgeMs: 0, afterProcessing: SFTP_POST_ACTION.NONE, moveToDirectory: '',
    }, () => {
      const mine = ++connections;
      const mock = makeMockSftpClient(state, {});
      let lists = 0;
      // Each connection is closed by the server after its second listing.
      return { ...mock, list: async (dir) => { lists += 1; if (lists > 2) throw new Error(`connection ${String(mine)} closed`); return mock.list(dir); } };
    }, logger);
    source.setDispatcher(dispatcher);
    source.setHealthHandler((failure) => { seen.push(failure); });
    await source.onStart();

    await vi.waitFor(() => { expect(connections).toBeGreaterThanOrEqual(3); }, WAIT);
    await source.onStop();

    expect(seen.filter((failure) => failure !== null)).toEqual([]);
  });
});

describe('a DICOM source', () => {
  it('says so when the list of an association that still needs its message cannot be read', async () => {
    const { source, seen } = await started(async () => {
      const partner = await dicom();
      const lists = path.join(folders.at(-1)!, 'in', '.galvanigraph-pending', 'c1');
      // A folder in the place of a list is found and cannot be read.
      return { ...partner, up: async () => { await fs.mkdir(path.join(lists, 'a1.jsonl'), { recursive: true }); } };
    });

    await vi.waitFor(() => { expect(seen.some((failure) => failure?.message.includes('could not be read'))).toBe(true); }, WAIT);
    await source.onStop();
  });
});

describe('a DATABASE source', () => {
  it('says what the database refused by its code: its text can quote a value of a row', async () => {
    const refused = { ok: false, value: null, error: Object.assign(new Error('invalid input syntax for type date: "DOE^JANE"'), { code: '22007' }) };
    const pool = { create: async () => OK, destroy: async () => OK, firstReadOnly: async () => refused } as unknown as DatabasePool;
    const seen: Array<Error | null> = [];
    const source = new DatabaseReceiver({
      host: 'db.test', port: 5432, database: 'd', username: 'u', password: 'p', selectQuery: 'SELECT 1', updateQuery: '', updateMode: UPDATE_MODE.NEVER,
      pollingIntervalMs: 100, rowFormat: ROW_FORMAT.JSON,
    }, pool, logger);
    source.setDispatcher(dispatcher);
    source.setHealthHandler((failure) => { seen.push(failure); });

    await source.onStart();
    await vi.waitFor(() => { expect(seen.length).toBeGreaterThan(0); }, WAIT);
    await source.onStop();

    expect(seen[0]?.message).toBe('The database failed with 22007; the server log has its text');
  });
});
