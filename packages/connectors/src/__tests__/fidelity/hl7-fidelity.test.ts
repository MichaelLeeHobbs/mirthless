import * as net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { settleWithin, splitHl7Batch, type Hl7Message } from '@galvanigraph/core-util';
import { parseForSandbox } from '@galvanigraph/engine';
import { UNIT_WAIT_MS } from '../../../../test-limits.js';
import { checkRandom, FIRST_SEED } from '../../../../test-random.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { deployChannel, teardownAll, type DeployedChannel } from '../e2e/support/e2e-harness.js';
import { mllpDestination, mllpSource } from '../e2e/support/tcp-helpers.js';
import { BATCHES, CORPUS, bytesOf, textOf } from './hl7-corpus.js';
import { edited, placesOf, type Place } from './hl7-model.js';
import { randomMessage } from './hl7-random.js';

type Message = Pick<Hl7Message, 'getRaw' | 'getText' | 'isNull' | 'set' | 'setNull' | 'setText' | 'toString'>;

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
  // Odd, because a plain field gives four places, one of each level.
  const step = Math.ceil(places.length / most) | 1;
  return places.filter((_, i) => i % step === 0);
}

function readsEveryValue(text: string, segments: readonly string[], most: number): void {
  const message = read(text);
  const places = spread(placesOf(segments), most);

  const values = places.map(({ path }) => [path, message.getRaw(path) ?? '', message.isNull(path)]);

  expect(values).toEqual(places.map(({ path, text: value }) => [path, value, value === '""']));
  for (const { path } of places) message.getText(path);
  expect(message.toString() === read(text).toString()).toBe(true);
}

function changesOnlyWhatIsSet(text: string, segments: readonly string[], most: number): void {
  spread(writable(segments), most).forEach((place, i) => {
    const message = read(text);
    const value = i % 2 === 0 ? EDIT : '""';
    if (value === EDIT) message.set(place.path, EDIT);
    else message.setNull(place.path);
    const [written, expected] = [message.toString(), edited(segments, place, value).join('\r')];
    // Compared here first: a diff of two texts of a megabyte takes minutes.
    if (written !== expected) expect({ set: place.path, written }).toEqual({ set: place.path, written: expected });
  });
}

/** Of the values that are one text. The escapes may be spelled otherwise after it, as `\X0A\` for `\.br\`. */
function readsTheSameTextOnceWritten(text: string, segments: readonly string[], most: number): void {
  const message = read(text);
  const [header] = segments;
  const separators = [header![3]!, header![4]!, header![5]!, header![7]!];
  const places = spread(writable(segments).filter((place) => !separators.some((separator) => place.text.includes(separator))), most);
  const texts = places.map(({ path }) => [path, message.getText(path) ?? '']);
  for (const [path, value] of texts) message.setText(path!, value!);

  expect(places.map(({ path }) => [path, message.getText(path) ?? ''])).toEqual(texts);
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

function controlId(segments: readonly string[]): Place | undefined {
  return placesOf(segments.slice(0, 1)).find(({ path }) => path === 'MSH[1].10');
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

const SCRIPTS = {
  'utf-8': "msg.get('MSH.10');",
  'iso-8859-1': "msg.get('MSH.10');",
  edits: `msg.set('MSH.10', '${EDIT}');`,
};

describe('an HL7 message that goes through a channel', () => {
  const delivered: Buffer[] = [];
  const deployed: DeployedChannel[] = [];
  const senders = new Map<keyof typeof SCRIPTS, net.Socket>();
  const partner = net.createServer((socket) => {
    onFrame(socket, (content) => {
      delivered.push(content);
      socket.write(frame(Buffer.from('MSH|^~\\&|EHR|||||ACK|1|P|2.5\rMSA|AA')));
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => { partner.listen(0, '127.0.0.1', resolve); });
    const { port } = partner.address() as net.AddressInfo;
    for (const channel of Object.keys(SCRIPTS) as (keyof typeof SCRIPTS)[]) {
      const charset = channel === 'edits' ? 'utf-8' : channel;
      const source = await freePort();
      deployed.push(await deployChannel({
        channelId: `00000000-0000-0000-0000-0000000003${String(44 + deployed.length)}`,
        dataType: 'HL7V2',
        source: mllpSource(source, { charset }),
        transformer: SCRIPTS[channel],
        destinations: [{ metaDataId: 1, name: 'partner', connector: mllpDestination(port, { charset }) }],
      }));
      const sender = net.createConnection({ host: '127.0.0.1', port: source });
      await new Promise<void>((resolve, reject) => { sender.once('connect', resolve).once('error', reject); });
      senders.set(channel, sender);
    }
  });

  afterAll(async () => {
    for (const sender of senders.values()) sender.destroy();
    await teardownAll(deployed);
    partner.close();
  });

  async function deliver(content: Buffer, channel: keyof typeof SCRIPTS): Promise<Buffer[]> {
    const sender = senders.get(channel)!;
    delivered.length = 0;
    let answer = 'no answer';
    await settleWithin(new Promise<void>((answered) => {
      onFrame(sender.removeAllListeners('data'), (received) => { answer = received.toString(); answered(); });
      sender.write(frame(content));
    }), UNIT_WAIT_MS);
    expect(answer).toMatch(/\rMSA.AA/);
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
      await checkRandom(seed, text, async () => { expect((await deliver(Buffer.from(text), 'utf-8')).map(String)).toEqual([text]); });
    }
  });

  const withControlId = CORPUS.filter(({ charset, segments }) => charset === undefined && controlId(segments) !== undefined);

  it.each(withControlId)('reaches the partner with nothing changed but what the script sets: $name', async (message) => {
    const segments = message.readAs ?? message.segments;
    const expected = edited(segments, controlId(segments)!, EDIT).join('\r');
    const received = (await deliver(bytesOf(message), 'edits')).map(String);

    expect(received.map(({ length }) => length)).toEqual([expected.length]);
    expect(received[0] === expected).toBe(true);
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

  it('reads as the same text when that is written back', () => { readsTheSameTextOnceWritten(text, segments, 5_000); });
});

describe('random HL7 messages that a script changes', () => {
  it.each(Array.from({ length: 10 }, (_, part) => part))('keep all that was not set, part %i', async (part) => {
    for (let seed = FIRST_SEED + part * 50; seed < FIRST_SEED + (part + 1) * 50; seed++) {
      const { text, segments } = randomMessage(seed);
      await checkRandom(seed, text, () => {
        readsEveryValue(text, segments, Infinity);
        changesOnlyWhatIsSet(text, segments, 10);
        isTheSameWithEveryValueWrittenBack(text, segments, Infinity);
        readsTheSameTextOnceWritten(text, segments, Infinity);
      });
    }
  });
});

describe('a batch of HL7 messages', () => {
  it.each(BATCHES)('comes apart into its messages as they are: $name', ({ text, messages }) => {
    expect(splitHl7Batch(text)).toEqual(messages.map((segments) => segments.join('\r')));
  });

  it.each(BATCHES)('gives messages that keep all that was not set: $name', ({ text, messages }) => {
    splitHl7Batch(text).forEach((message, i) => {
      readsEveryValue(message, messages[i]!, Infinity);
      changesOnlyWhatIsSet(message, messages[i]!, TRIES);
      isTheSameWithEveryValueWrittenBack(message, messages[i]!, Infinity);
    });
  });
});
