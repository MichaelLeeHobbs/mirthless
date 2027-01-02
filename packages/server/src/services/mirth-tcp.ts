// A Mirth TCP Listener and TCP Sender: what of their settings GalvaniGraph has, and what it does not (D-421).
// Their charset and binary data are with the File connector's in mirth-import.service.ts.

import { answerWait, type AnswerWait } from './mirth-answer-wait.js';
import { destinationGroup, getBoolean, getNestedRecord, getString, numberOrReference, sourceGroup } from './mirth-xml.js';

const MIRTH_SENDER_WAIT_MS = 5_000;

const NEW_CONNECTION = '1';
const NEW_CONNECTION_AFTER_RESTART = '2';

function text(propsNode: Record<string, unknown>, key: string): string {
  return (getString(propsNode, key) ?? '').trim();
}

function framing(propsNode: Record<string, unknown>): Record<string, unknown> {
  const mode = getNestedRecord(propsNode, 'transmissionModeProperties') ?? {};
  const start = (getString(mode, 'startOfMessageBytes') ?? '0B').toUpperCase();
  const end = (getString(mode, 'endOfMessageBytes') ?? '1C0D').toUpperCase();
  return start === '0B' && end === '1C0D' ? {} : { frameStart: start, frameEnd: end };
}

interface Partner {
  readonly host: string;
  readonly port: string;
  /** Mirth before 3.0.2 kept it where it keeps the address to listen on. */
  readonly inListener: boolean;
}

/** The address a Listener connects to, or null when it waits for the partner. */
function partnerOf(propsNode: Record<string, unknown>): Partner | null {
  if (getBoolean(propsNode, 'serverMode', true)) return null;
  const inListener = getString(propsNode, 'remoteAddress') === null;
  const listener = getNestedRecord(propsNode, 'listenerConnectorProperties') ?? {};
  return inListener ? { host: text(listener, 'host'), port: text(listener, 'port'), inListener }
    : { host: text(propsNode, 'remoteAddress'), port: text(propsNode, 'remotePort'), inListener };
}

export function tcpListenerProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const listener = partnerOf(propsNode)?.inListener === true ? {} : getNestedRecord(propsNode, 'listenerConnectorProperties') ?? {};
  const host = getString(listener, 'host');
  const port = getString(listener, 'port');
  const connections = numberOrReference(text(propsNode, 'maxConnections'));
  return {
    ...(host ? { host } : {}),
    ...(port ? { port: numberOrReference(port) } : {}),
    ...(connections === 0 || connections === '' ? {} : { maxConnections: connections }),
    ...framing(propsNode),
  };
}

function answers(propsNode: Record<string, unknown>): boolean {
  return text(sourceGroup(propsNode) ?? {}, 'responseVariable') !== 'None';
}

function listenerChanges(propsNode: Record<string, unknown>): readonly string[] {
  const changes: string[] = [];
  const partner = partnerOf(propsNode);
  if (partner !== null) {
    changes.push(`connects to the partner in Mirth (${partner.host}:${partner.port}), and GalvaniGraph would wait for the partner to connect`);
  }
  if (answers(propsNode) && text(propsNode, 'respondOnNewConnection') === NEW_CONNECTION) {
    changes.push(`sends its answers to ${text(propsNode, 'responseAddress')}:${text(propsNode, 'responsePort')} in Mirth, and GalvaniGraph would send them on the connection the message came on`);
  }
  return changes;
}

export function tcpListenerHold(propsNode: Record<string, unknown>): string | null {
  const changes = listenerChanges(propsNode);
  return changes.length === 0 ? null : `its TCP Listener ${changes.join('; it ')}`;
}

export function tcpListenerWarnings(propsNode: Record<string, unknown>, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the TCP Listener`;
  const runs: string[] = [];
  if (!getBoolean(propsNode, 'keepConnectionOpen', true)) runs.push('closes the connection after each answer (here: it stays open until it is quiet for 5 minutes)');
  if (answers(propsNode) && text(propsNode, 'respondOnNewConnection') === NEW_CONNECTION_AFTER_RESTART) {
    runs.push('sends an answer it could not give before a restart on a new connection (here: it is not sent)');
  }
  return [
    ...listenerChanges(propsNode).map((change) => `${prefix} ${change}`),
    ...(runs.length === 0 ? [] : [`${prefix} runs differently in Mirth: it ${runs.join('; it ')}`]),
  ];
}

function senderWait(propsNode: Record<string, unknown>): AnswerWait {
  return answerWait(text(propsNode, 'responseTimeout'), MIRTH_SENDER_WAIT_MS);
}

export function tcpSenderProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const host = getString(propsNode, 'remoteAddress');
  const port = getString(propsNode, 'remotePort');
  return {
    ...(host ? { host } : {}),
    ...(port ? { port: numberOrReference(port) } : {}),
    ...senderWait(propsNode).properties,
    ...framing(propsNode),
  };
}

const REFUSALS = ['AE', 'CE', 'AR', 'CR'] as const;
const ACCEPTANCES = ['AA', 'CA'] as const;

/** Mirth compares only the start of the answer's code with each of its own. */
function counts(codes: readonly string[], answer: string): boolean {
  return codes.some((code) => answer.startsWith(code));
}

function validates({ dest, propsNode }: TcpSender): boolean {
  const transformer = getNestedRecord(dest, 'responseTransformer') ?? {};
  const settings = destinationGroup(propsNode) ?? {};
  // Mirth 3.0 kept the setting with the connector, under another name.
  const validated = getBoolean(settings, 'validateResponse', getBoolean(propsNode, 'processHL7ACK', true));
  return validated && (getString(transformer, 'inboundDataType') ?? 'HL7V2') === 'HL7V2';
}

/** An answer that Mirth's validation takes and GalvaniGraph does not. */
function takesMore(sender: TcpSender): string | null {
  const taken = REFUSALS.filter((code) => validates(sender) && delivers(sender.dest, code));
  return taken.length === 0 ? null : `takes the answers ${taken.join(', ')} as delivered`;
}

function validation(dest: Record<string, unknown>): Record<string, unknown> {
  const inbound = getNestedRecord(getNestedRecord(dest, 'responseTransformer') ?? {}, 'inboundProperties') ?? {};
  return getNestedRecord(inbound, 'responseValidationProperties') ?? {};
}

function codeLists(dest: Record<string, unknown>): { readonly failures: readonly string[]; readonly successes: readonly string[] } {
  const of = (key: string, usual: string): string[] => (getString(validation(dest), key) ?? usual).split(',').filter((code) => code !== '');
  return { failures: [...of('errorACKCode', 'AE,CE'), ...of('rejectedACKCode', 'AR,CR')], successes: of('successfulACKCode', 'AA,CA') };
}

/** Mirth looks for a failure first, and takes a code of no list as an invalid answer. */
function delivers(dest: Record<string, unknown>, answer: string): boolean {
  const { failures, successes } = codeLists(dest);
  return !counts(failures, answer) && counts(successes, answer);
}

/** An acceptance that Mirth counts as a failure. */
function takesFewer(sender: TcpSender): readonly string[] {
  return validates(sender) ? ACCEPTANCES.filter((code) => !delivers(sender.dest, code)) : [];
}

interface TcpSender {
  readonly dest: Record<string, unknown>;
  readonly propsNode: Record<string, unknown>;
  readonly queued: boolean;
}

function senderChanges(sender: TcpSender): readonly string[] {
  const { propsNode, queued } = sender;
  const changes: string[] = [];
  const ignores = ignoresAnswer(sender);
  if (getBoolean(propsNode, 'serverMode', false)) changes.push('waits for the partner to connect in Mirth, and GalvaniGraph would connect to the partner');
  if (ignores && queued) changes.push('ignores the answer in Mirth, and its queue would send a message again until it gets one here');
  if (ignores) return changes;
  const fewer = takesFewer(sender);
  if (fewer.length > 0) changes.push(`does not take the answer ${fewer.join(', ')} as delivered in Mirth, and GalvaniGraph would`);
  return changes;
}

export function tcpSenderHold(sender: TcpSender, destination: string): string | null {
  const changes = senderChanges(sender);
  return changes.length === 0 ? null : `the TCP Sender "${destination}" ${changes.join('; it ')}`;
}

/**
 * A warning even with a queue: it says what Mirth skips, not what the partner answers. Mirth 3.2 wrote
 * the control ID setting as off into every channel it upgraded, so off is not a choice someone made.
 */
function uncheckedAnswer(sender: TcpSender): string | null {
  if (ignoresAnswer(sender)) return null;
  const error = 'here a message is an ERROR, though the partner got it, unless';
  if (!validates(sender)) {
    const again = sender.queued ? ', and the queue sends it again after an answer that is no HL7 acknowledgement' : '';
    return `takes any answer as delivered in Mirth; ${error} the partner answers AA or CA${again}`;
  }
  const settings = validation(sender.dest);
  const checksId = getBoolean(settings, 'validateMessageControlId', Object.keys(settings).length === 0);
  return checksId ? null : `takes an answer that names another message as delivered in Mirth; ${error} the answer names the message sent`;
}

function ignoresAnswer({ propsNode }: TcpSender): boolean {
  return getBoolean(propsNode, 'ignoreResponse', false);
}

/** Mirth's queue sends a message again after a code that is in none of its lists. */
function retriedRefusals(sender: TcpSender): string | null {
  if (!sender.queued || ignoresAnswer(sender) || !validates(sender)) return null;
  const { failures } = codeLists(sender.dest);
  const again = REFUSALS.filter((code) => !counts(failures, code) && !delivers(sender.dest, code));
  return again.length === 0 ? null : `sends a message again in Mirth after the answers ${again.join(', ')}; here it is an ERROR, unless you turn on Retry Refusals, which sends it again after every refusal`;
}

/** With a queue, an ignored answer holds the channel (see {@link senderChanges}). */
function refusedAnswer(sender: TcpSender): string | null {
  if (ignoresAnswer(sender)) return sender.queued ? null : 'ignores the answer in Mirth; GalvaniGraph waits for an acknowledgement, and a message that gets none is an ERROR';
  const more = takesMore(sender);
  return more === null ? null : `${more} in Mirth; the message is an ERROR here, though the partner got it`;
}

export function tcpSenderWarnings(sender: TcpSender, destination: string, channelName: string): string[] {
  const { propsNode, queued } = sender;
  const other = [uncheckedAnswer(sender), refusedAnswer(sender), retriedRefusals(sender), ignoresAnswer(sender) ? null : senderWait(propsNode).warning];
  if (queued && !ignoresAnswer(sender) && !getBoolean(propsNode, 'queueOnResponseTimeout', true)) {
    other.push('does not queue a message again in Mirth when it gets no answer in time; GalvaniGraph\'s queue sends it again');
  }
  if (getBoolean(propsNode, 'overrideLocalBinding', false) && !getBoolean(propsNode, 'serverMode', false)) {
    other.push(`connects from the address ${text(propsNode, 'localAddress')}:${text(propsNode, 'localPort')} in Mirth; GalvaniGraph leaves that to the system, so check what the partner's firewall lets in`);
  }
  return [...senderChanges(sender), ...other.filter((text) => text !== null)].map((what) => `Channel "${channelName}": the TCP Sender "${destination}" ${what}`);
}
