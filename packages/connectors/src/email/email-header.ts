import libmime from 'libmime';
import addressparser from 'nodemailer/lib/addressparser';
import { headerText, readFields } from '../mime-header.js';

/** An email may be as large as a string can be, and this runs while the engine waits. */
const MAX_HEADER_BYTES = 1_048_576;
const MAX_FIELD_TEXT = 65_536;
const ENVELOPE_FIELDS: ReadonlySet<string> = new Set(['subject', 'from', 'to', 'date']);

export interface Envelope {
  readonly subject: string;
  /** The first address, without its name. */
  readonly from: string;
  readonly to: string;
  /** ISO 8601, or the header's own text when it is no date. */
  readonly date: string;
}

function firstAddress(text: string): string {
  return addressparser(text)[0]?.address ?? '';
}

function dateText(text: string): string {
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? text : date.toISOString();
}

/** Read here and not asked of the mail server, whose answer grows with what the header holds and may be more than imapflow takes. */
export function envelopeOf(source: Buffer): Envelope {
  const fields = readFields(source.subarray(0, MAX_HEADER_BYTES), 0, ENVELOPE_FIELDS)?.fields;
  const text = (name: string): string => headerText((fields?.get(name) ?? '').slice(0, MAX_FIELD_TEXT)).trim();
  return { subject: libmime.decodeWords(text('subject')), from: firstAddress(text('from')), to: firstAddress(text('to')), date: dateText(text('date')) };
}
