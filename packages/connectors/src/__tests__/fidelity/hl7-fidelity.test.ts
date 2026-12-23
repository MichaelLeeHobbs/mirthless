import * as net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { splitHl7Batch, type Hl7Message } from '@galvanigraph/core-util';
import { parseForSandbox } from '@galvanigraph/engine';
import { checkRandom, FIRST_SEED } from '../../../../test-random.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { deployChannel, teardownAll, type DeployedChannel } from '../e2e/support/e2e-harness.js';
import { mllpDestination, mllpSource } from '../e2e/support/tcp-helpers.js';
import { BATCHES, CORPUS, bytesOf, textOf } from './hl7-corpus.js';
import { edited, placesOf, type Place } from './hl7-model.js';
import { randomMessage } from './hl7-random.js';

type Message = Pick<Hl7Message, 'getRaw' | 'set' | 'toString'>;

/** As a channel gives a message to its scripts. */
function read(text: string): Message {
  return parseForSandbox(text, 'HL7V2') as Message;
}

const EDIT = 'EDITED';
/** A script can read a part of a field with a higher number, but not write it (#705). */
const LAST_WRITABLE_PART = 65_536;

function writable(segments: readonly string[]): readonly Place[] {
  return placesOf(segments).filter(({ at }) => at.slice(1).every((index) => index < LAST_WRITABLE_PART));
}

/** That many spread over the message, or all of them. A long one repeats the same few shapes. */
function spread(places: readonly Place[], most: number): readonly Place[] {
  const step = Math.max(1, Math.ceil(places.length / most));
  return places.filter((_, i) => i % step === 0);
}

function readsEveryValue(text: string, segments: readonly string[], most: number): void {
  const message = read(text);
  const places = spread(placesOf(segments), most);

  expect(places.map(({ path }) => [path, message.getRaw(path) ?? ''])).toEqual(places.map(({ path, text: value }) => [path, value]));
}

function changesOnlyWhatIsSet(text: string, segments: readonly string[], most: number): void {
  for (const place of spread(writable(segments), most)) {
    const message = read(text);
    message.set(place.path, EDIT);
    const [written, expected] = [message.toString(), edited(segments, place, EDIT).join('\r')];
    // Compared here first: a diff of two texts of a megabyte takes minutes.
    if (written !== expected) expect({ set: place.path, written }).toEqual({ set: place.path, written: expected });
  }
}

/** `set` writes a line break in a value as an escape (D-224), which is the one thing that writing a value back changes. MSH-2 of a header is not written. */
function withEscapedLineFeeds(segments: readonly string[]): readonly string[] {
  const [field, escape] = [segments[0]![3]!, segments[0]![6]!];
  return segments.map((segment) => {
    const kept = segment.startsWith(`MSH${field}`) ? segment.split(field, 2).join(field) : '';
    return kept + segment.slice(kept.length).replaceAll('\n', `${escape}X0A${escape}`);
  });
}

function isTheSameWithEveryValueWrittenBack(text: string, segments: readonly string[], most: number): void {
  const message = read(text);
  const places = spread(writable(segments), most);
  for (const { path } of places) message.set(path, message.getRaw(path) ?? '');
  const reached = new Set(places.map(({ segment }) => segment));
  const expected = withEscapedLineFeeds(segments).map((segment, i) => (reached.has(i) ? segment : segments[i]!)).join('\r');
  const written = message.toString();

  if (written !== expected) expect(written).toBe(expected);
}

const START = 0x0b;
const END = Buffer.from([0x1c, 0x0d]);

/** Collects frames as the bytes they are, where the connectors read text. */
function onFrame(socket: net.Socket, take: (content: Buffer) => void): void {
  let received = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    received = Buffer.concat([received, chunk as Buffer]);
    if (!received.subarray(-2).equals(END)) return;
    take(received.subarray(1, -2));
    received = Buffer.alloc(0);
  });
}

function frame(content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([START]), content, END]);
}

describe('an HL7 message that no script changes', () => {
  const delivered: Buffer[] = [];
  const deployed: DeployedChannel[] = [];
  const senders = new Map<string, net.Socket>();
  const partner = net.createServer((socket) => {
    onFrame(socket, (content) => {
      delivered.push(content);
      socket.write(frame(Buffer.from('MSH|^~\\&|EHR|||||ACK|1|P|2.5\rMSA|AA')));
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => { partner.listen(0, '127.0.0.1', resolve); });
    const { port } = partner.address() as net.AddressInfo;
    for (const charset of ['utf-8', 'iso-8859-1']) {
      const source = await freePort();
      deployed.push(await deployChannel({
        channelId: `00000000-0000-0000-0000-0000000003${String(44 + deployed.length)}`,
        dataType: 'HL7V2',
        source: mllpSource(source, { charset }),
        transformer: "msg.get('MSH.10');",
        destinations: [{ metaDataId: 1, name: 'partner', connector: mllpDestination(port, { charset }) }],
      }));
      const sender = net.createConnection({ host: '127.0.0.1', port: source });
      await new Promise<void>((resolve, reject) => { sender.once('connect', resolve).once('error', reject); });
      senders.set(charset, sender);
    }
  });

  afterAll(async () => {
    for (const sender of senders.values()) sender.destroy();
    await teardownAll(deployed);
    partner.close();
  });

  async function deliver(content: Buffer, charset: 'utf-8' | 'iso-8859-1'): Promise<Buffer[]> {
    const sender = senders.get(charset)!;
    delivered.length = 0;
    const answer = await new Promise<Buffer>((answered) => {
      onFrame(sender.removeAllListeners('data'), answered);
      sender.write(frame(content));
    });
    expect(answer.toString()).toMatch(/\rMSA.AA/);
    return delivered;
  }

  it.each(CORPUS)('reaches the partner byte for byte: $name', async (message) => {
    const sent = bytesOf(message);
    // Windows-1252 goes through a channel set to Latin-1, as many do: its bytes keep their numbers.
    const [received, ...more] = await deliver(sent, message.charset === undefined ? 'utf-8' : 'iso-8859-1');

    expect(more).toEqual([]);
    expect(received?.length).toBe(sent.length);
    expect(received?.equals(sent)).toBe(true);
  });

  it('reaches the partner byte for byte: random messages', async () => {
    for (let seed = FIRST_SEED; seed < FIRST_SEED + 100; seed++) {
      const { text } = randomMessage(seed);
      const received = await deliver(Buffer.from(text), 'utf-8');
      checkRandom(seed, text, () => { expect(received.map(String)).toEqual([text]); });
    }
  });
});

/** Values of one message that are tried one by one. */
const TRIES = 80;

describe.each(CORPUS)('an HL7 message that a script changes: $name', (message) => {
  const text = textOf(message);
  const segments = message.readAs ?? message.segments;

  it('is read by path as it is written', () => { readsEveryValue(text, segments, 5_000); });

  it('changes only in the value that is set', () => { changesOnlyWhatIsSet(text, segments, text.length > 100_000 ? 4 : TRIES); });

  it('stays the same when every value is written back', () => { isTheSameWithEveryValueWrittenBack(text, segments, 5_000); });
});

describe('random HL7 messages that a script changes', () => {
  it.each(Array.from({ length: 10 }, (_, part) => part))('keep all that was not set, part %i', (part) => {
    for (let seed = FIRST_SEED + part * 50; seed < FIRST_SEED + (part + 1) * 50; seed++) {
      const { text, segments } = randomMessage(seed);
      checkRandom(seed, text, () => {
        readsEveryValue(text, segments, Infinity);
        changesOnlyWhatIsSet(text, segments, 10);
        isTheSameWithEveryValueWrittenBack(text, segments, Infinity);
      });
    }
  });
});

describe('a batch of HL7 messages', () => {
  it.each(BATCHES)('comes apart into its messages as they are: $name', ({ text, messages }) => {
    expect(splitHl7Batch(text)).toEqual(messages.map((segments) => segments.join('\r')));
  });
});
