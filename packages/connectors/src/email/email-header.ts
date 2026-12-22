import { isUtf8 } from 'node:buffer';
import libmime from 'libmime';
import addressparser from 'nodemailer/lib/addressparser';

const LINE_FEED = 0x0a;
/** Of an address list, only the first address is wanted. */
const MAX_ADDRESS_TEXT = 65_536;
const ENVELOPE_FIELDS: ReadonlySet<string> = new Set(['subject', 'from', 'to', 'date']);

export interface HeaderFields {
  /** By name in lower case, the first of each. Unfolded, each character a byte. */
  readonly fields: ReadonlyMap<string, string>;
  readonly bodyAt: number;
}

export interface HeaderLimits {
  /** Null is returned for a header longer than this. */
  readonly maxBytes: number;
  /** A line that ends the header, and is no part of it. */
  readonly endsBefore: (line: string) => boolean;
}

export function lineEnd(source: Buffer, at: number): number {
  const end = source.indexOf(LINE_FEED, at);
  return end === -1 ? source.length : end;
}

/** The fields of these names in the header at `start`. Linear in its bytes: anyone can send an email. */
export function readFields(source: Buffer, start: number, names: ReadonlySet<string>, limits?: HeaderLimits): HeaderFields | null {
  const lines = new Map<string, string[]>();
  let current: string[] | undefined;
  let at = start;
  let bodyAt = source.length;
  while (at < source.length) {
    const end = lineEnd(source, at);
    if (limits !== undefined && end + 1 - start > limits.maxBytes) return null;
    const line = source.toString('latin1', at, end).replace(/\r$/, '');
    if (line === '') { bodyAt = end + 1; break; }
    if (limits?.endsBefore(line) === true) { bodyAt = at; break; }
    if (line.startsWith(' ') || line.startsWith('\t')) {
      current?.push(line);
    } else {
      const colon = line.indexOf(':');
      const name = line.slice(0, Math.max(colon, 0)).trim().toLowerCase();
      current = undefined;
      if (names.has(name) && !lines.has(name)) {
        current = [line.slice(colon + 1)];
        lines.set(name, current);
      }
    }
    at = end + 1;
  }
  return { fields: new Map([...lines].map(([name, parts]) => [name, parts.join('')])), bodyAt };
}

export interface Envelope {
  readonly subject: string;
  /** The first address, without its name. */
  readonly from: string;
  readonly to: string;
  /** ISO 8601, or the header's own text when it is no date. */
  readonly date: string;
}

function firstAddress(text: string): string {
  return addressparser(text.slice(0, MAX_ADDRESS_TEXT))[0]?.address ?? '';
}

function dateText(text: string): string {
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? text : date.toISOString();
}

/** Read here and not asked of the mail server, whose answer grows with what the header holds and may be more than imapflow takes. */
export function envelopeOf(source: Buffer): Envelope {
  const fields = readFields(source, 0, ENVELOPE_FIELDS)?.fields;
  const text = (name: string): string => {
    const bytes = Buffer.from(fields?.get(name) ?? '', 'latin1');
    return bytes.toString(isUtf8(bytes) ? 'utf-8' : 'latin1').trim();
  };
  return { subject: libmime.decodeWords(text('subject')), from: firstAddress(text('from')), to: firstAddress(text('to')), date: dateText(text('date')) };
}
