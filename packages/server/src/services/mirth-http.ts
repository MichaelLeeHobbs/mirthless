// A Mirth HTTP Sender and HTTP Listener: what they become here, and what of them does not (D-301).
// What would change a message, or an answer that says whether it was taken, holds the channel.

import { HTTP_SOURCE_METHODS, isServerReplyHeader } from '@galvanigraph/core-models';
import { isPlainObject, trimEndOf } from '@galvanigraph/core-util';
import { answerWait, type AnswerWait } from './mirth-answer-wait.js';
import { httpListenerAuth } from './mirth-not-carried.js';
import { isVariableName } from './mirth-references.js';
import { RESPONDS_ON_RECEIPT } from './mirth-running.js';
import { getBoolean, getString, sourceGroup, stringList, toRecordList } from './mirth-xml.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const SERVER_DEFAULT = 'DEFAULT_ENCODING';
const CHARSET_LABEL = /;\s*charset\s*=\s*"?([^";]*)"?/i;

/** GalvaniGraph writes UTF-8. Mirth says which charset it wrote, and a text one that says nothing can be read as ISO-8859-1. A type that a message fills stays as written. */
function labelledUtf8(contentType: string): string {
  return contentType.includes('$') ? contentType : `${trimEndOf(contentType.replace(CHARSET_LABEL, ''), '; ')}; charset=UTF-8`;
}

function text(propsNode: Record<string, unknown>, key: string): string {
  return (getString(propsNode, key) ?? '').trim();
}

/** Null for UTF-8. */
function otherCharset(name: string | null): string | null {
  if (name === null || /^utf-?8$/i.test(name)) return null;
  return name === '' ? SERVER_DEFAULT : name;
}

/** A name with several values keeps them joined with ", ", as one HTTP header carries them. Before 3.2, Mirth wrote one value beside the name and no list. */
function linkedMap(node: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isPlainObject(node)) return result;
  for (const entry of toRecordList(node['entry'])) {
    const [name, value] = stringList(entry);
    if (name) result[name] = value ?? stringList(entry['list']).join(', ');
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

function senderWait(propsNode: Record<string, unknown>): AnswerWait {
  return answerWait(text(propsNode, 'socketTimeout'), DEFAULT_TIMEOUT_MS);
}

function isHeader(wanted: string): (row: readonly [string, string]) => boolean {
  return ([name]) => name.trim().toLowerCase() === wanted;
}

/** With a body, Mirth sends the Content-Type of its setting, whatever the table says. */
function senderHeaders(propsNode: Record<string, unknown>): Record<string, string> {
  if (getBoolean(propsNode, 'useHeadersVariable', false)) return {};
  const rows = Object.entries(linkedMap(propsNode['headers']));
  return Object.fromEntries(sendsBody(propsNode) ? rows.filter((row) => !isHeader('content-type')(row)) : rows);
}

export function httpSenderProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {
    method: senderMethod(propsNode),
    headers: senderHeaders(propsNode),
    parameters: getBoolean(propsNode, 'useParametersVariable', false) ? {} : linkedMap(propsNode['parameters']),
    ...senderWait(propsNode).properties,
    // GalvaniGraph sends one with a DELETE, and with no template that is the message.
    ...(senderMethod(propsNode) === 'DELETE' ? { template: '' } : {}),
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
  if (Object.entries(senderHeaders(propsNode)).filter(isHeader('content-encoding')).some(([, value]) => /^\s*(x-)?gzip\s*$/i.test(value))) {
    changes.push('compresses its content with gzip in Mirth, and GalvaniGraph would send it as it is under a header that says gzip');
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
  // Mirth 3.0 has one setting for both.
  const wrapsAll = getBoolean(propsNode, 'includeHeadersInResponse', false);
  if (wrapsAll || getBoolean(propsNode, 'responseXmlBody', false)) {
    const metadata = wrapsAll || getBoolean(propsNode, 'responseIncludeMetadata', false) ? ', with its status and headers,' : '';
    warnings.push(`${prefix} wraps the answer in XML${metadata} for scripts and for a caller that gets it; GalvaniGraph gives them the answer's body`);
  }
  const wait = senderWait(propsNode).warning;
  if (wait !== null) warnings.push(`${prefix} ${wait}`);
  return warnings;
}

/** Velocity also reads `$name` and `$!{name}`, but `$name.x` and `$name(` as code. */
const VARIABLE_REFERENCE = /\$!?(?:\{([\w-]+)\}|([A-Za-z_]\w*)(?![\w(]|\.[A-Za-z_]))/g;
/** What Velocity works out, unlike the dollar of a price. */
const CODE = /\$!?[A-Za-z_{]|#[A-Za-z{]/;

/** The same text with its variables as `${name}`; null when Mirth's template engine works out more than a variable. */
function asPlaceholders(value: string): string | null {
  const names: string[] = [];
  const rest = value.replace(VARIABLE_REFERENCE, (whole: string, braced?: string, bare?: string) => {
    const name = braced ?? bare ?? '';
    if (!isVariableName(name)) return whole;
    names.push(name);
    return '';
  });
  if (names.length === 0 && !value.includes('$')) return value;
  return CODE.test(rest) ? null : value.replace(VARIABLE_REFERENCE, (_whole: string, braced?: string, bare?: string) => `\${${braced ?? bare ?? ''}}`);
}

function answersOnReceipt(propsNode: Record<string, unknown>): boolean {
  return getString(sourceGroup(propsNode) ?? {}, 'responseVariable') === RESPONDS_ON_RECEIPT;
}

/** Undefined for a status that is not carried, which is then 200, as for one Mirth cannot read. */
function answerStatus(propsNode: Record<string, unknown>): number | string | undefined {
  const status = text(propsNode, 'responseStatusCode');
  if (status.includes('$')) return answersOnReceipt(propsNode) ? undefined : asPlaceholders(status) ?? undefined;
  const code = Number(status);
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
}

interface AnswerHeader {
  readonly name: string;
  readonly value: string;
  /** Why it is left out. */
  readonly lost: string | null;
}

function lostHeader(propsNode: Record<string, unknown>, [name, value]: readonly [string, string]): string | null {
  if (isServerReplyHeader(name)) return 'which GalvaniGraph sets itself';
  if (name.includes('$')) return 'whose name GalvaniGraph does not fill: set it in a script, in the map that responseHeadersVariable names';
  if (value.includes('$') && answersOnReceipt(propsNode)) return 'which is filled for each message, and here the answer goes out before any script has run';
  return asPlaceholders(value) === null ? 'whose value Mirth\'s template engine works out: set it in a script, in the map that responseHeadersVariable names' : null;
}

/** A Set-Cookie that comes twice, which cannot be joined into one header as others can. */
function cookieNames(propsNode: Record<string, unknown>): readonly string[] {
  const list = propsNode['responseHeaders'];
  if (!isPlainObject(list)) return [];
  return toRecordList(list['entry']).filter((entry) => stringList(entry['list']).length > 1)
    .flatMap((entry) => stringList(entry).slice(0, 1)).filter((name) => name.toLowerCase() === 'set-cookie');
}

/** A Content-Type that a message fills is a header like the others here. */
function answerHeaders(propsNode: Record<string, unknown>): readonly AnswerHeader[] {
  const contentType = text(propsNode, 'responseContentType');
  const rows = getBoolean(propsNode, 'useResponseHeadersVariable', false) ? {} : linkedMap(propsNode['responseHeaders']);
  const cookies = cookieNames(propsNode);
  return Object.entries({ ...(contentType.includes('$') ? { 'Content-Type': contentType } : {}), ...rows }).map(([name, value]) => ({
    name, value: asPlaceholders(value) ?? value,
    lost: cookies.includes(name) ? 'which comes more than once: set it in a script as a list, in the map that responseHeadersVariable names' : lostHeader(propsNode, [name, value]),
  }));
}

/** The map variable with the headers of the answer; null for none, or for one no script has set in time. */
function answerHeadersVariable(propsNode: Record<string, unknown>): string | null {
  const variable = getBoolean(propsNode, 'useResponseHeadersVariable', false) ? text(propsNode, 'responseHeadersVariable') : '';
  return variable === '' ? null : variable;
}

function answerProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const headers = answerHeaders(propsNode).filter(({ lost }) => lost === null).map(({ name, value }) => [name, value] as const);
  const contentType = text(propsNode, 'responseContentType');
  const variable = answersOnReceipt(propsNode) ? null : answerHeadersVariable(propsNode);
  const status = answerStatus(propsNode);
  return {
    ...(contentType === '' || contentType.includes('$') ? {} : { responseContentType: getBoolean(propsNode, 'responseDataTypeBinary', false) ? contentType : labelledUtf8(contentType) }),
    ...(status === undefined ? {} : { responseStatusCode: status }),
    ...(headers.length === 0 ? {} : { responseHeaders: Object.fromEntries(headers) }),
    ...(variable === null ? {} : { responseHeadersVariable: variable }),
  };
}

/**
 * Mirth's HTTP Listener takes every method, serves every path under its context path (empty: all
 * paths) and answers with its configured content type, status and headers.
 */
export function httpListenerProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const contextPath = getString(propsNode, 'contextPath') ?? '';
  return {
    path: contextPath.startsWith('/') ? contextPath : `/${contextPath}`,
    matchSubpaths: true,
    method: [...HTTP_SOURCE_METHODS],
    ...httpListenerAuth(propsNode),
    ...answerProperties(propsNode),
  };
}

function answersNothing(propsNode: Record<string, unknown>): boolean {
  const source = sourceGroup(propsNode) ?? {};
  return ['', 'None'].includes(getString(source, 'responseVariable') ?? '');
}

function listenerChanges(propsNode: Record<string, unknown>): readonly string[] {
  const changes: string[] = [];
  // Mirth 3.0 has one setting, with the opposite meaning, for all three.
  const wrapsAll = !getBoolean(propsNode, 'bodyOnly', true);
  if (wrapsAll || getBoolean(propsNode, 'xmlBody', false)) {
    const parts = !wrapsAll && getBoolean(propsNode, 'parseMultipart', true) ? ', its multipart parts read' : '';
    const metadata = wrapsAll || getBoolean(propsNode, 'includeMetadata', false) ? ', with its headers and parameters' : '';
    changes.push(`gives the channel an XML document of the request${parts}${metadata} in Mirth, and GalvaniGraph would give it the body (the rest is in the source map)`);
  }
  const status = text(propsNode, 'responseStatusCode');
  if (!answersOnReceipt(propsNode) && asPlaceholders(status) === null) changes.push(`answers with the status ${status} in Mirth, and GalvaniGraph would answer 200 to every message it takes, also where that is meant to say it failed`);
  if (getBoolean(propsNode, 'responseDataTypeBinary', false) && !answersNothing(propsNode)) {
    changes.push('decodes its answer from base64 in Mirth, and GalvaniGraph would answer the base64 text');
  }
  return changes;
}

export function httpListenerHold(propsNode: Record<string, unknown>): string | null {
  const changes = listenerChanges(propsNode);
  return changes.length === 0 ? null : `its HTTP Listener ${changes.join('; it ')}`;
}

function staticPaths(propsNode: Record<string, unknown>): readonly string[] {
  const list = propsNode['staticResources'];
  return isPlainObject(list) ? Object.values(list).flatMap(toRecordList).map((resource) => text(resource, 'contextPath').split('?')[0] ?? '') : [];
}

function answerWarnings(propsNode: Record<string, unknown>, prefix: string): readonly string[] {
  const warnings: string[] = [];
  const status = text(propsNode, 'responseStatusCode');
  if (typeof answerStatus(propsNode) === 'number') {
    warnings.push(`${prefix} answers ${status} in Mirth also when the message failed; GalvaniGraph answers 500 then (errorStatusCode), so that the caller learns of it`);
  } else if (answerStatus(propsNode) !== undefined) {
    warnings.push(`${prefix} takes the status of its answer from a script. What a script puts in a map is lost here when that script then throws, so the caller gets 500 (errorStatusCode); set the status in an earlier script, or do not throw after setting it`);
  }
  for (const { name, lost } of answerHeaders(propsNode)) {
    if (lost !== null) warnings.push(`${prefix} answers without the header ${name}, ${lost}`);
  }
  if (answersOnReceipt(propsNode)) {
    const variable = answerHeadersVariable(propsNode);
    const early = [...(status.includes('$') ? [`the status ${status}, but 200`] : []), ...(variable === null ? [] : [`the headers in the map variable "${variable}"`])];
    warnings.push(...early.map((what) => `${prefix} answers without ${what}, because the answer goes out before any script has run`));
  }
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
    ...listenerChanges(propsNode).map((change) => `${prefix} ${change}`),
    ...answerWarnings(propsNode, prefix),
  ];
  if (text(propsNode, 'binaryMimeTypes') !== '') {
    warnings.push(`${prefix} keeps binary bodies as base64 in Mirth; GalvaniGraph refuses them (415) unless bodyCharset is base64, which applies to every body`);
  }
  const timeout = text(propsNode, 'timeout');
  if (timeout !== '' && timeout !== String(DEFAULT_TIMEOUT_MS)) {
    warnings.push(`${prefix} ${timeout === '0' ? 'never closes a connection for being without traffic' : `closes a connection after ${timeout} ms without traffic`} in Mirth, a setting GalvaniGraph does not have`);
  }
  return warnings;
}
