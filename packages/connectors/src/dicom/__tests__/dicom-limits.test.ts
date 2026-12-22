// How much the DICOM Listener takes from a sender, over real associations.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import pkg from 'dcmjs-dimse';
import type { DispatchResult, MessageDispatcher } from '../../base.js';
import type { Result } from '@galvanigraph/core-util';
import { DicomReceiver } from '../dicom-receiver.js';
import { freePort } from '../../__fixtures__/free-port.js';

const { Client, Dataset, constants, requests } = pkg;
const { CEchoRequest, CStoreRequest } = requests;
const { Status } = constants;

const CT = '1.2.840.10008.5.1.4.1.1.2';
const IMPLICIT = '1.2.840.10008.1.2';
/** PS3.4 B.2.3: Refused, out of resources. */
const OUT_OF_RESOURCES = 0xa700;
const PROCESSED: Result<DispatchResult> = { ok: true, value: { messageId: 1, status: 'PROCESSED' }, error: null };
const TIMEOUTS = { connectTimeout: 10_000, associationTimeout: 10_000, pduTimeout: 10_000 };
const MAX_INSTANCE_BYTES = 2_500_000;
/** What the listener tells every sender. */
const ANNOUNCED_PDU_BYTES = 262_144;

let dir: string;
let port: number;
let listener: DicomReceiver;
let sockets: net.Socket[];

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dicom-limits-')));
  port = await freePort();
  sockets = [];
  listener = new DicomReceiver({
    port,
    storageDir: dir,
    aeTitle: 'LISTENER',
    // Longer than a test may take, so that no connection here is ended by it.
    connectionTimeoutMs: 120_000,
    maxInstanceBytes: MAX_INSTANCE_BYTES,
    dispatchMode: 'PER_FILE',
    postAction: 'NONE',
    moveToDirectory: '',
    channelId: 'channel-1',
    roots: { allowed: [dir], denied: [] },
  });
  listener.setDispatcher((async () => PROCESSED) as MessageDispatcher);
  const started = await listener.onStart();
  if (!started.ok) throw started.error;
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await listener.onStop();
  await fs.rm(dir, { recursive: true, force: true });
});

/** An implicit VR element of group 0008, or the pixel data. */
function element(group: number, number: number, value: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt16LE(group, 0);
  header.writeUInt16LE(number, 2);
  header.writeUInt32LE(value.length, 4);
  return Buffer.concat([header, value]);
}

function uid(value: string): Buffer {
  return Buffer.from(value.length % 2 === 0 ? value : `${value}\0`);
}

/** An image of exactly this many bytes, its pixels counting up so that a byte out of place shows. */
function image(instance: string, size: number): Buffer {
  const names = Buffer.concat([element(0x0008, 0x0016, uid(CT)), element(0x0008, 0x0018, uid(instance))]);
  const pixels = Buffer.alloc(size - names.length - 8);
  for (let at = 0; at + 4 <= pixels.length; at += 4) pixels.writeUInt32LE(at, at);
  return Buffer.concat([names, element(0x7fe0, 0x0010, pixels)]);
}

class RawDataset extends Dataset {
  constructor(instance: string, private readonly bytes: Buffer) {
    super({ SOPClassUID: CT, SOPInstanceUID: instance }, IMPLICIT);
  }
  override getDenaturalizedDataset(): Buffer { return this.bytes; }
}

function clientOf(images: readonly { readonly instance: string; readonly size: number }[], statuses: number[]): InstanceType<typeof Client> {
  const client = new Client();
  for (const { instance, size } of images) {
    const request = new CStoreRequest(new RawDataset(instance, image(instance, size)));
    request.on('response', (response: { getStatus(): number }) => { statuses.push(response.getStatus()); });
    client.addRequest(request);
  }
  return client;
}

/** C-STORE these in one association; the answers in order. */
async function store(...images: readonly { readonly instance: string; readonly size: number }[]): Promise<number[]> {
  const statuses: number[] = [];
  const client = clientOf(images, statuses);
  await new Promise<void>((resolve, reject) => {
    client.on('networkError', reject);
    client.on('closed', () => { resolve(); });
    client.send('127.0.0.1', port, 'SCU', 'LISTENER', TIMEOUTS);
  });
  return statuses;
}

async function stored(): Promise<string[]> {
  return (await fs.readdir(dir)).filter((name) => name.endsWith('.dcm')).sort();
}

describe('an instance over maxInstanceBytes', () => {
  it('is refused and not kept, and the rest of its association is stored', async () => {
    const statuses = await store(
      { instance: '1.2.1', size: MAX_INSTANCE_BYTES },
      { instance: '1.2.2', size: MAX_INSTANCE_BYTES + 2 },
      { instance: '1.2.3', size: 1_000 },
    );

    expect(statuses).toEqual([Status.Success, OUT_OF_RESOURCES, Status.Success]);
    expect(await stored()).toEqual(['1.2.1.dcm', '1.2.3.dcm']);
  });
});

/** The bytes a library's client opens an association with. */
async function associationRequest(): Promise<Buffer> {
  const server = net.createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const first = new Promise<Buffer>((resolve) => {
    server.once('connection', (socket) => {
      socket.on('error', () => undefined);
      socket.once('data', (data: Buffer) => { resolve(data); socket.destroy(); });
    });
  });
  const client = clientOf([{ instance: '1.2.3', size: 1_000 }], []);
  client.on('networkError', () => undefined);
  client.send('127.0.0.1', (server.address() as net.AddressInfo).port, 'SCU', 'LISTENER', TIMEOUTS);
  const request = await first;
  await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  return request;
}

/** Where the maximum PDU length (PS3.8 D.1) is in an association request or its answer. */
function maxPduLengthAt(pdu: Buffer): number {
  const item = pdu.indexOf(Buffer.from([0x51, 0x00, 0x00, 0x04]));
  if (item < 0) throw new Error('No maximum PDU length');
  return item + 4;
}

interface Peer {
  readonly socket: net.Socket;
  /** All that came from the listener. */
  received(): Buffer;
  readonly closed: Promise<void>;
}

async function connect(): Promise<Peer> {
  const socket = net.connect(port, '127.0.0.1');
  sockets.push(socket);
  let received = Buffer.alloc(0);
  socket.on('error', () => undefined);
  socket.on('data', (data: Buffer) => { received = Buffer.concat([received, data]); });
  const closed = new Promise<void>((resolve) => { socket.once('close', () => { resolve(); }); });
  await new Promise<void>((resolve) => { socket.once('connect', resolve); });
  return { socket, received: () => received, closed };
}

async function associate(change: (request: Buffer) => void = () => undefined): Promise<Peer> {
  const request = await associationRequest();
  change(request);
  const peer = await connect();
  peer.socket.write(request);
  await expect.poll(() => peer.received()[0]).toBe(0x02);
  return peer;
}

const COMMAND = 0x01;
const LAST = 0x02;

function fragment(control: number, value: Buffer): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt32BE(value.length + 2, 0);
  header.writeUInt8(1, 4);
  header.writeUInt8(control, 5);
  return Buffer.concat([header, value]);
}

function dataPdu(...fragments: readonly Buffer[]): Buffer {
  const body = Buffer.concat(fragments);
  const header = Buffer.alloc(6);
  header.writeUInt8(0x04, 0);
  header.writeUInt32BE(body.length, 2);
  return Buffer.concat([header, body]);
}

function us(value: number): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
}

/** A C-STORE request for an instance, its dataset still to come. */
function storeCommand(instance: string): Buffer {
  return Buffer.concat([
    element(0x0000, 0x0002, uid(CT)),
    element(0x0000, 0x0100, us(0x0001)),
    element(0x0000, 0x0110, us(1)),
    element(0x0000, 0x0700, us(0)),
    element(0x0000, 0x0800, us(0x0000)),
    element(0x0000, 0x1000, uid(instance)),
  ]);
}

describe('what a sender sends that is not an image', () => {
  it('is told the longest PDU the listener takes, also when it sets no limit of its own', async () => {
    const peer = await associate((request) => { request.writeUInt32BE(0, maxPduLengthAt(request)); });

    expect(peer.received().readUInt32BE(maxPduLengthAt(peer.received()))).toBe(ANNOUNCED_PDU_BYTES);
  });

  it('ends the connection when one PDU goes on far past that length', async () => {
    const peer = await connect();
    peer.socket.write(Buffer.from([0x01, 0x00, 0x7f, 0xff, 0xff, 0xff]));

    peer.socket.write(Buffer.alloc(1_200_000));

    await peer.closed;
    expect(await store({ instance: '1.2.3', size: 1_000 })).toEqual([Status.Success]);
  });

  it('ends the association when a command goes on without an end', async () => {
    const peer = await associate();

    for (let i = 0; i < 6; i++) peer.socket.write(dataPdu(fragment(COMMAND, Buffer.alloc(200_000))));

    await peer.closed;
    expect(await stored()).toEqual([]);
  });

  it('may be any number of verifications', async () => {
    const answers = await new Promise<number>((resolve, reject) => {
      let count = 0;
      const client = new Client();
      for (let i = 0; i < 50; i++) {
        const request = new CEchoRequest();
        request.on('response', () => { count++; });
        client.addRequest(request);
      }
      client.on('networkError', reject);
      client.on('closed', () => { resolve(count); });
      client.send('127.0.0.1', port, 'SCU', 'LISTENER', TIMEOUTS);
    });
    expect(answers).toBe(50);
  });
});

it('stores an image whose fragments share PDUs in the order they came', async () => {
  const peer = await associate();
  const bytes = image('1.2.9', 210_000);
  const command = storeCommand('1.2.9');

  peer.socket.write(Buffer.concat([
    dataPdu(fragment(COMMAND | LAST, command)),
    dataPdu(fragment(0, bytes.subarray(0, 100_000)), fragment(0, bytes.subarray(100_000, 200_000))),
    dataPdu(fragment(LAST, bytes.subarray(200_000))),
  ]));

  await expect.poll(stored).toEqual(['1.2.9.dcm']);
  await expect.poll(async () => (await fs.readFile(path.join(dir, '1.2.9.dcm'))).subarray(-bytes.length).equals(bytes)).toBe(true);
});
