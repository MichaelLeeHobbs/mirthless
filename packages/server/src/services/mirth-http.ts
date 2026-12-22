// A Mirth HTTP Sender and HTTP Listener: what they become here, and what of them does not (D-301).
// What would change a message, or an answer that says whether it was taken, holds the channel.

import { isPlainObject } from '@galvanigraph/core-util';
import { httpListenerAuth } from './mirth-not-carried.js';
import { getBoolean, getNestedRecord, getString, numberOrReference, stringList, toRecordList } from './mirth-xml.js';

const DEFAULT_TIMEOUT = '30000';
const SERVER_DEFAULT = 'DEFAULT_ENCODING';
const CHARSET_LABEL = /;\s*charset\s*=\s*"?([^";]*)"?/i;

/** GalvaniGraph writes UTF-8. Mirth says which charset it wrote, and a text one that says nothing can be read as ISO-8859-1. A type that a message fills stays as written. */
function labelledUtf8(contentType: string): string {
  return contentType.includes('$') ? contentType : `${contentType.replace(CHARSET_LABEL, '')}; charset=UTF-8`;
}

function text(propsNode: Record<string, unknown>, key: string): string {
  return (getString(propsNode, key) ?? '').trim();
}

/** Null for UTF-8. */
function otherCharset(name: string | null): string | null {
  if (name === null || /^utf-?8$/i.test(name)) return null;
  return name === '' ? SERVER_DEFAULT : name;
}

/** A name with several values keeps them joined with ", ", as one HTTP header carries them. */
function linkedMap(node: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isPlainObject(node)) return result;
  for (const entry of toRecordList(node['entry'])) {
    const name = getString(entry, 'string');
    if (name) result[name] = stringList(entry['list']).join(', ');
  }
  return result;
}

function senderMethod(propsNode: Record<string, unknown>): string {
  return (getString(propsNode, 'method') ?? 'post').toUpperCase();
}

/** Mirth writes a body, and its charset, for these only. */
function sendsBody(propsNode: Record<string, unknown>): boolean {
  return ['POST', 'PUT', 'PATCH'].includes(senderMethod(propsNode));
}

function senderCharset(propsNode: Record<string, unknown>): string | null {
  if (!sendsBody(propsNode) || getBoolean(propsNode, 'dataTypeBinary', false)) return null;
  const label = CHARSET_LABEL.exec(text(propsNode, 'contentType'))?.[1]?.trim();
  const charset = label ?? getString(propsNode, 'charset')?.trim() ?? null;
  // Apache's client, which Mirth sends with, writes a text without a charset so.
  return otherCharset(charset === 'NONE' ? 'ISO-8859-1' : charset);
}

function senderTimeout(propsNode: Record<string, unknown>): Record<string, unknown> {
  const timeout = numberOrReference(text(propsNode, 'socketTimeout') || DEFAULT_TIMEOUT);
  const readable = typeof timeout === 'number' ? timeout > 0 && timeout !== Number(DEFAULT_TIMEOUT) : timeout.includes('${');
  return readable ? { responseTimeout: timeout } : {};
}

export function httpSenderProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {
    method: senderMethod(propsNode),
    headers: getBoolean(propsNode, 'useHeadersVariable', false) ? {} : linkedMap(propsNode['headers']),
    parameters: getBoolean(propsNode, 'useParametersVariable', false) ? {} : linkedMap(propsNode['parameters']),
    ...senderTimeout(propsNode),
  };
  const contentType = getString(propsNode, 'contentType');
  if (contentType) result['contentType'] = getBoolean(propsNode, 'dataTypeBinary', false) ? contentType : labelledUtf8(contentType);
  if (getBoolean(propsNode, 'useAuthentication', false) && getString(propsNode, 'authenticationType') === 'Basic') {
    result['basicAuth'] = { username: getString(propsNode, 'username') ?? '', password: getString(propsNode, 'password') ?? '' };
  }
  return result;
}

function bodyChanges(propsNode: Record<string, unknown>): readonly string[] {
  const changes: string[] = [];
  if (!sendsBody(propsNode)) return changes;
  if (senderMethod(propsNode) === 'POST' && getBoolean(propsNode, 'multipart', false)) {
    changes.push('sends its content as a file of a multipart form in Mirth, and GalvaniGraph would send it as the body');
  } else if (/^application\/x-www-form-urlencoded/i.test(text(propsNode, 'contentType'))) {
    changes.push('sends its parameters as the body in Mirth, and GalvaniGraph would send them in the URL with its content as the body');
  }
  if (getBoolean(propsNode, 'dataTypeBinary', false)) changes.push('decodes its content from base64 in Mirth, and GalvaniGraph would send the base64 text');
  const charset = senderCharset(propsNode);
  if (charset !== null && charset !== SERVER_DEFAULT) changes.push(`writes ${charset} in Mirth, and GalvaniGraph would write UTF-8`);
  return changes;
}

function senderChanges(propsNode: Record<string, unknown>): readonly string[] {
  const fromVariable = (what: string, use: string, variable: string): string[] => getBoolean(propsNode, use, false)
    ? [`takes its ${what} from the map variable "${text(propsNode, variable)}" in Mirth, and GalvaniGraph would send none`] : [];
  return [
    ...fromVariable('headers', 'useHeadersVariable', 'headersVariable'),
    ...fromVariable('query parameters', 'useParametersVariable', 'parametersVariable'),
    ...bodyChanges(propsNode),
  ];
}

export function httpSenderHold(propsNode: Record<string, unknown>, destination: string): string | null {
  const changes = senderChanges(propsNode);
  return changes.length === 0 ? null : `the HTTP Sender "${destination}" ${changes.join('; it ')}`;
}

export function httpSenderWarnings(propsNode: Record<string, unknown>, destination: string, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the HTTP Sender "${destination}"`;
  const warnings = senderChanges(propsNode).map((change) => `${prefix} ${change}`);
  if (getBoolean(propsNode, 'useAuthentication', false) && getString(propsNode, 'authenticationType') === 'Digest') {
    warnings.push(`${prefix} uses Digest authentication, which GalvaniGraph does not have; its credentials were dropped, so requests go without them. Build the Authorization header in a JavaScript writer`);
  }
  if (senderCharset(propsNode) === SERVER_DEFAULT) warnings.push(`${prefix} wrote the Mirth server's default charset (often windows-1252 on Windows before Java 18); GalvaniGraph writes UTF-8`);
  // Not its address, which can hold a login.
  if (getBoolean(propsNode, 'useProxyServer', false)) warnings.push(`${prefix} sends through a proxy in Mirth; GalvaniGraph connects to the server itself, so this server must be able to reach it`);
  if (getBoolean(propsNode, 'responseXmlBody', false)) {
    warnings.push(`${prefix} wraps the answer in XML, with its status and headers, for scripts and for a caller that gets it; GalvaniGraph gives them the answer's body`);
  }
  if (text(propsNode, 'socketTimeout') === '0') warnings.push(`${prefix} waits for an answer without a limit in Mirth; GalvaniGraph waits 30 seconds unless responseTimeout is set`);
  return warnings;
}

/** A status Mirth fills for each message; a script sets it to tell the caller that something failed. */
function filledStatus(propsNode: Record<string, unknown>): string | null {
  const status = text(propsNode, 'responseStatusCode');
  return status.includes('$') ? status : null;
}

/**
 * Mirth's HTTP Listener serves every path under its context path (empty: all
 * paths) and answers with its configured content type and status.
 */
export function httpListenerProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const contextPath = getString(propsNode, 'contextPath') ?? '';
  const result: Record<string, unknown> = {
    path: contextPath.startsWith('/') ? contextPath : `/${contextPath}`,
    matchSubpaths: true,
    ...httpListenerAuth(propsNode),
  };
  const contentType = getString(propsNode, 'responseContentType');
  if (contentType) result['responseContentType'] = getBoolean(propsNode, 'responseDataTypeBinary', false) ? contentType : labelledUtf8(contentType);
  const status = Number(getString(propsNode, 'responseStatusCode') ?? '');
  if (Number.isInteger(status) && status >= 100 && status <= 599) result['responseStatusCode'] = status;
  return result;
}

function answersNothing(propsNode: Record<string, unknown>): boolean {
  const source = getNestedRecord(propsNode, 'sourceConnectorProperties') ?? {};
  return ['', 'None'].includes(getString(source, 'responseVariable') ?? '');
}

function listenerChanges(propsNode: Record<string, unknown>): readonly string[] {
  const changes: string[] = [];
  if (getBoolean(propsNode, 'xmlBody', false)) {
    const parts = getBoolean(propsNode, 'parseMultipart', true) ? ', its multipart parts read' : '';
    const metadata = getBoolean(propsNode, 'includeMetadata', false) ? ', with its headers and parameters' : '';
    changes.push(`gives the channel an XML document of the request${parts}${metadata} in Mirth, and GalvaniGraph would give it the body (the rest is in the source map)`);
  }
  const status = filledStatus(propsNode);
  if (status !== null) changes.push(`answers with the status ${status} in Mirth, and GalvaniGraph would answer 200 to every message it takes, also where that is meant to say it failed`);
  if (getBoolean(propsNode, 'responseDataTypeBinary', false) && !answersNothing(propsNode)) {
    changes.push('decodes its answer from base64 in Mirth, and GalvaniGraph would answer the base64 text');
  }
  return changes;
}

export function httpListenerHold(propsNode: Record<string, unknown>): string | null {
  const changes = listenerChanges(propsNode);
  return changes.length === 0 ? null : `its HTTP Listener ${changes.join('; it ')}`;
}

function answerHeaders(propsNode: Record<string, unknown>): string | null {
  if (getBoolean(propsNode, 'useResponseHeadersVariable', false)) return `the headers in the map variable "${text(propsNode, 'responseHeadersVariable')}"`;
  const names = Object.keys(linkedMap(propsNode['responseHeaders']));
  return names.length === 0 ? null : `the headers ${names.join(', ')}`;
}

function staticPaths(propsNode: Record<string, unknown>): readonly string[] {
  const list = propsNode['staticResources'];
  return isPlainObject(list) ? Object.values(list).flatMap(toRecordList).map((resource) => text(resource, 'contextPath')) : [];
}

function answerWarnings(propsNode: Record<string, unknown>, prefix: string): readonly string[] {
  const warnings: string[] = [];
  const headers = answerHeaders(propsNode);
  if (headers !== null) warnings.push(`${prefix} answers with ${headers} in Mirth; GalvaniGraph's answer has only its Content-Type`);
  const charset = getBoolean(propsNode, 'responseDataTypeBinary', false) ? null : otherCharset(getString(propsNode, 'charset')?.trim() ?? null);
  if (charset !== null) warnings.push(`${prefix} answers in ${charset === SERVER_DEFAULT ? 'the Mirth server\'s default charset' : charset}; GalvaniGraph answers in UTF-8 and says so`);
  const paths = staticPaths(propsNode);
  if (paths.length > 0) warnings.push(`${prefix} serves static resources (${paths.join(', ')}) in Mirth; GalvaniGraph serves none, so serve them elsewhere`);
  return warnings;
}

/**
 * The listener's `charset` is no guide to its request bodies, so it does not set
 * `bodyCharset`: Mirth encodes responses in it, and reads a body in the charset the
 * request declares, else as UTF-8 for JSON and ISO-8859-1 for the rest.
 */
export function httpListenerWarnings(propsNode: Record<string, unknown>, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the HTTP Listener`;
  const warnings = [
    `${prefix} refuses (415) text that is not UTF-8 unless its charset is declared or bodyCharset is set; Mirth reads it as ISO-8859-1`,
    `${prefix} takes only POST and refuses (405) any other method, which Mirth takes; set its method if callers use another`,
    ...listenerChanges(propsNode).map((change) => `${prefix} ${change}`),
    ...answerWarnings(propsNode, prefix),
  ];
  if (text(propsNode, 'binaryMimeTypes') !== '') {
    warnings.push(`${prefix} keeps binary bodies as base64 in Mirth; GalvaniGraph refuses them (415) unless bodyCharset is base64, which applies to every body`);
  }
  const timeout = text(propsNode, 'timeout');
  if (timeout !== '' && timeout !== DEFAULT_TIMEOUT) warnings.push(`${prefix} closes a connection after ${timeout} ms without traffic in Mirth, a setting GalvaniGraph does not have`);
  return warnings;
}
