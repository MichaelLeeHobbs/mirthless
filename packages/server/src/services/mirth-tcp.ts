// A Mirth TCP Listener and TCP Sender: what of their settings GalvaniGraph has, and what it does not (D-421).
// Their charset and binary data are with the File connector's in mirth-import.service.ts.

import { answerWait, type AnswerWait } from './mirth-answer-wait.js';
import { getBoolean, getNestedRecord, getString, numberOrReference } from './mirth-xml.js';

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

export function tcpListenerProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const listener = getNestedRecord(propsNode, 'listenerConnectorProperties') ?? {};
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

function listenerChanges(propsNode: Record<string, unknown>): readonly string[] {
  const changes: string[] = [];
  if (!getBoolean(propsNode, 'serverMode', true)) {
    changes.push(`connects to the partner in Mirth (${text(propsNode, 'remoteAddress')}:${text(propsNode, 'remotePort')}), and GalvaniGraph would wait for the partner to connect`);
  }
  if (text(propsNode, 'respondOnNewConnection') === NEW_CONNECTION) {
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
  const silence = text(propsNode, 'receiveTimeout');
  if (silence !== '' && silence !== '0') runs.push(`closes a connection after ${silence} ms without data (here: 5 minutes)`);
  if (!getBoolean(propsNode, 'keepConnectionOpen', true)) runs.push('closes the connection after each answer (here: it stays open)');
  if (text(propsNode, 'respondOnNewConnection') === NEW_CONNECTION_AFTER_RESTART) {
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
  const settings = getNestedRecord(propsNode, 'destinationConnectorProperties') ?? {};
  // Mirth 3.0 kept the setting with the connector, under another name.
  const validated = getBoolean(settings, 'validateResponse', getBoolean(propsNode, 'processHL7ACK', true));
  return validated && (getString(transformer, 'inboundDataType') ?? 'HL7V2') === 'HL7V2';
}

/** An answer that Mirth's validation takes and GalvaniGraph does not. */
function takesMore(sender: TcpSender): string | null {
  if (!validates(sender)) return null;
  const { dest } = sender;
  const refused = failureCodes(dest);
  const taken = REFUSALS.filter((code) => !counts(refused, code));
  if (taken.length > 0) return `takes the answers ${taken.join(', ')} as delivered`;
  return getBoolean(validation(dest), 'validateMessageControlId', true) ? null : 'takes an answer that names another message as delivered';
}

function validation(dest: Record<string, unknown>): Record<string, unknown> {
  const inbound = getNestedRecord(getNestedRecord(dest, 'responseTransformer') ?? {}, 'inboundProperties') ?? {};
  return getNestedRecord(inbound, 'responseValidationProperties') ?? {};
}

function failureCodes(dest: Record<string, unknown>): readonly string[] {
  const of = (key: string, usual: string): string[] => (getString(validation(dest), key) ?? usual).split(',').filter((code) => code !== '');
  return [...of('errorACKCode', 'AE,CE'), ...of('rejectedACKCode', 'AR,CR')];
}

/** An acceptance that Mirth counts as a failure. */
function takesFewer(sender: TcpSender): readonly string[] {
  return validates(sender) ? ACCEPTANCES.filter((code) => counts(failureCodes(sender.dest), code)) : [];
}

interface TcpSender {
  readonly dest: Record<string, unknown>;
  readonly propsNode: Record<string, unknown>;
  readonly queued: boolean;
}

function senderChanges(sender: TcpSender): readonly string[] {
  const { propsNode, queued } = sender;
  const changes: string[] = [];
  if (getBoolean(propsNode, 'serverMode', false)) changes.push('waits for the partner to connect in Mirth, and GalvaniGraph would connect to the partner');
  const ignores = getBoolean(propsNode, 'ignoreResponse', false);
  if (ignores && queued) changes.push('ignores the answer in Mirth, and its queue would send a message again until it gets one here');
  if (ignores) return changes;
  const more = takesMore(sender);
  if (more !== null && queued) changes.push(`${more} in Mirth, and its queue would send the message again here`);
  const fewer = takesFewer(sender);
  if (fewer.length > 0) changes.push(`counts the answer ${fewer.join(', ')} as a failure in Mirth, and GalvaniGraph would take it as delivered`);
  return changes;
}

export function tcpSenderHold(sender: TcpSender, destination: string): string | null {
  const changes = senderChanges(sender);
  return changes.length === 0 ? null : `the TCP Sender "${destination}" ${changes.join('; it ')}`;
}

/** Unvalidated is a warning even with a queue: it says what Mirth skips, not that the partner refuses anything. */
function unvalidatedAnswer(sender: TcpSender): string | null {
  if (validates(sender) || getBoolean(sender.propsNode, 'ignoreResponse', false)) return null;
  return sender.queued
    ? 'takes any answer as delivered in Mirth; GalvaniGraph\'s queue sends a message again until the partner answers AA or CA'
    : 'takes any answer as delivered in Mirth; a message the partner answers with anything but AA or CA is an ERROR here, though the partner got it';
}

function unqueuedAnswer(sender: TcpSender): string | null {
  if (sender.queued) return null;
  if (getBoolean(sender.propsNode, 'ignoreResponse', false)) return 'ignores the answer in Mirth; GalvaniGraph waits for an acknowledgement, and a message that gets none is an ERROR';
  const more = takesMore(sender);
  return more === null ? null : `${more} in Mirth; the message is an ERROR here, though the partner got it`;
}

export function tcpSenderWarnings(sender: TcpSender, destination: string, channelName: string): string[] {
  const { propsNode, queued } = sender;
  const other = [unvalidatedAnswer(sender), unqueuedAnswer(sender), senderWait(propsNode).warning];
  const ignores = getBoolean(propsNode, 'ignoreResponse', false);
  if (queued && !ignores && !getBoolean(propsNode, 'queueOnResponseTimeout', true)) {
    other.push('does not queue a message again in Mirth when it gets no answer in time; GalvaniGraph\'s queue sends it again');
  }
  if (getBoolean(propsNode, 'overrideLocalBinding', false)) {
    other.push(`connects from the address ${text(propsNode, 'localAddress')}:${text(propsNode, 'localPort')} in Mirth; GalvaniGraph leaves that to the system, so check what the partner's firewall lets in`);
  }
  return [...senderChanges(sender), ...other.filter((text) => text !== null)].map((what) => `Channel "${channelName}": the TCP Sender "${destination}" ${what}`);
}
