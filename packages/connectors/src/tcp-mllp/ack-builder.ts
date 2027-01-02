// The MLLP source must return a real HL7 acknowledgement, never raw destination
// content (e.g. a file path). The MLLP destination treats a NAK (MSA-1 =
// AE/AR/CE/CR) as an ERROR, not a silent SENT.

import { Hl7Message, createAck, formatTimestamp, escapeValue, newControlId, trimEndOf, type Hl7Encoding } from '@galvanigraph/core-util';

export type AckCode = 'AA' | 'AE' | 'AR';

/**
 * Always answers, even when the inbound message is not parseable HL7, so the
 * sender never times out into a retransmit loop. `textMessage` goes in MSA-3.
 */
export function buildAck(inbound: string, ackCode: AckCode, textMessage?: string): string {
  try {
    const msg = Hl7Message.parse(inbound);
    return createAck(msg, textMessage !== undefined ? { ackCode, textMessage } : { ackCode });
  } catch {
    return buildFallbackAck(ackCode, textMessage);
  }
}

const DEFAULT_ENCODING: Hl7Encoding = {
  fieldSep: '|', componentSep: '^', repetitionSep: '~', escapeChar: '\\', subComponentSep: '&', segmentSep: '\r',
};

function buildFallbackAck(ackCode: AckCode, textMessage?: string): string {
  const timestamp = formatTimestamp(new Date(), { utcOffset: true });
  const controlId = newControlId();
  const msh = ['MSH', '^~\\&', '', '', '', '', timestamp, '', 'ACK', controlId, 'P', '2.5.1'].join('|');
  const msaParts = ['MSA', ackCode, controlId];
  if (textMessage !== undefined) msaParts.push(escapeValue(textMessage, DEFAULT_ENCODING));
  return [msh, msaParts.join('|')].join('\r');
}

export interface AckClassification {
  readonly accepted: boolean;
  /** The partner did answer, and not with an accept for this message. Left out for an answer that cannot be read as either. */
  readonly refused?: true;
  readonly ackCode: string;
  /** MSA-2, when it has one. */
  readonly controlId?: string;
  readonly errorMessage?: string;
}

const ACCEPTS: ReadonlySet<string> = new Set(['AA', 'CA']);
const REFUSES: ReadonlySet<string> = new Set(['AE', 'AR', 'CE', 'CR']);

/**
 * A positive acknowledgement that names a different message is a failure: on a
 * reused connection the reply belongs to something else, and counting it would
 * mark an undelivered message SENT. MSA-2 may equal the whole sent MSH-10 or
 * only its first component, which some receivers echo alone; rejecting that
 * would resend, and so duplicate, a message the receiver already took.
 */
export function classifyAckResponse(response: string, sent?: SentControlId): AckClassification {
  const extracted = extractMsa(response);
  if (extracted === undefined) {
    return { accepted: false, ackCode: '', errorMessage: 'Unparseable acknowledgement response' };
  }

  const ackCode = extracted.code.toUpperCase();
  const read = { ackCode, ...(extracted.controlId ? { controlId: extracted.controlId } : {}) };
  const text = extracted.text ? `: ${extracted.text}` : '';
  if (!ACCEPTS.has(ackCode) && !REFUSES.has(ackCode)) {
    return { ...read, accepted: false, errorMessage: ackCode === '' ? 'Acknowledgement missing MSA-1' : `Acknowledgement with an unknown code (MSA-1=${ackCode})${text}` };
  }
  if (sent && namesAnother(read.controlId, sent)) {
    return {
      ...read,
      accepted: false,
      refused: true,
      errorMessage: `Acknowledgement is for a different message (MSA-1=${ackCode}, MSA-2=${read.controlId ?? ''}, sent ${sent.whole}), so it is not known whether the partner has this one${text}`,
    };
  }
  return ACCEPTS.has(ackCode) ? { ...read, accepted: true }
    : { ...read, accepted: false, refused: true, errorMessage: `Negative acknowledgement (MSA-1=${ackCode})${text}` };
}

/** Whether an MSA-2 names the message that was sent. */
export function namesMessage(ackedId: string | undefined, sent: SentControlId): boolean {
  return ackedId === sent.whole || ackedId === sent.first;
}

/** An empty MSA-2 names no message. */
export function namesAnother(ackedId: string | undefined, sent: SentControlId): boolean {
  return ackedId !== undefined && !namesMessage(ackedId, sent);
}

/**
 * Falls back to a segment scan for responses that omit MSH or have no MSA the parse found. Only a segment named
 * MSA counts, and MSA-1 is its first value, up to a `^`, `~` or `&`, as the parse reads it: HL7 tells a receiver
 * to ignore components it does not expect.
 */
function extractMsa(response: string): { code: string; controlId?: string; text?: string } | undefined {
  try {
    const msg = Hl7Message.parse(response);
    const code = msg.get('MSA.1');
    if (code !== undefined) {
      const controlId = withoutEmptyEnds(msg.getRaw('MSA.2'), msg.encoding);
      const text = msg.get('MSA.3');
      return { code, ...(controlId !== undefined ? { controlId } : {}), ...(text !== undefined ? { text } : {}) };
    }
  } catch {
    // No MSH / not parseable as a full message — try a manual scan below.
  }
  for (const seg of response.split(/[\r\n]+/)) {
    const fields = seg.split('|');
    if (fields[0] === 'MSA') {
      const code = (fields[1] ?? '').split(/[\^~&]/)[0] ?? '';
      return { code, ...(fields[2] ? { controlId: fields[2] } : {}), ...(fields[3] ? { text: fields[3] } : {}) };
    }
  }
  return undefined;
}

/** HL7 gives `MSG1^` and `MSG1` one meaning, so a receiver may echo either. */
function withoutEmptyEnds(raw: string | undefined, { repetitionSep, componentSep, subComponentSep }: Hl7Encoding): string | undefined {
  return raw?.split(repetitionSep)
    .map((repetition) => trimEndOf(repetition.split(componentSep).map((component) => trimEndOf(component, subComponentSep)).join(componentSep), componentSep))
    .join(repetitionSep);
}

/** MSH-10 of a sent message: the whole field as encoded, and its first component. */
export interface SentControlId {
  readonly whole: string;
  readonly first: string;
}

/** Read with the message's own separators, which encoded the id. */
export function controlIdOf(message: string): SentControlId | undefined {
  try {
    const msg = Hl7Message.parse(message);
    const whole = withoutEmptyEnds(msg.getRaw('MSH.10'), msg.encoding);
    if (whole === undefined || whole === '') return undefined;
    return { whole, first: withoutEmptyEnds(msg.getRaw('MSH.10.1'), msg.encoding) ?? whole };
  } catch {
    return undefined;
  }
}
