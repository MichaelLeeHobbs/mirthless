// A Mirth HTTP Sender and HTTP Listener: what they become here, and what of them does not (D-301).
// What would change a message, or an answer that says whether it was taken, holds the channel.

import { HTTP_SOURCE_METHODS, isServerReplyHeader } from '@galvanigraph/core-models';
import { escapeRegex, isPlainObject, trimEndOf } from '@galvanigraph/core-util';
import { answerWait, type AnswerWait } from './mirth-answer-wait.js';
import { httpListenerAuth } from './mirth-not-carried.js';
import { asPlaceholders } from './mirth-references.js';
import { convertPattern } from './mirth-regex.js';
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

/**
 * The content types whose bodies Mirth keeps as base64, as a pattern, or why there is no such pattern here.
 * Null for none. In Mirth they are a regular expression, or what the types begin with, by comma.
 */
function binaryTypes(propsNode: Record<string, unknown>, setting: 'binaryMimeTypes' | 'responseBinaryMimeTypes'): { readonly pattern: string } | string | null {
  const types = text(propsNode, setting);
  if (types === '') return null;
  if (types.includes('${') || asPlaceholders(types) !== types) return `${types}, which is filled in Mirth`;
  if (getBoolean(propsNode, `${setting}Regex`, false)) return convertPattern(types);
  const starts = types.split(',').map((type) => type.trim()).filter((type) => type !== '').map(escapeRegex);
  return starts.length === 0 ? null : { pattern: `(?:${starts.join('|')}).*` };
}

function carriedTypes(propsNode: Record<string, unknown>, setting: 'binaryMimeTypes' | 'responseBinaryMimeTypes'): string | null {
  const types = binaryTypes(propsNode, setting);
  return types === null || typeof types === 'string' ? null : types.pattern;
}

const LENIENT_BASE64 = 'Mirth leaves out what is not base64';

function senderMethod(propsNode: Record<string, unknown>): string {
  return (getString(propsNode, 'method') ?? 'post').toUpperCase();
}

/** Mirth writes a body, and its charset, for these only. */
function sendsBody(propsNode: Record<string, unknown>): boolean {
  return ['POST', 'PUT', 'PATCH'].includes(senderMethod(propsNode));
}

function sendsBinary(propsNode: Record<string, unknown>): boolean {
  return sendsBody(propsNode) && getBoolean(propsNode, 'dataTypeBinary', false);
}

/** Mirth builds one for a POST only. */
function sendsForm(propsNode: Record<string, unknown>): boolean {
  return senderMethod(propsNode) === 'POST' && getBoolean(propsNode, 'multipart', false);
}

/** Mirth sends its content as one file, with a name that no other message has, for a partner that stores by it. */
function onlyPart(contentType: string | undefined, isBinary: boolean): Record<string, unknown> {
  return { name: 'file', filename: '${channelId}-${messageId}-${metaDataId}.tmp', ...(contentType ? { contentType } : {}), ...(isBinary ? { base64: true } : {}), content: '${msg}' };
}

/** Mirth takes any type that is not Digest for Basic. */
function senderSignIn(propsNode: Record<string, unknown>): 'BASIC' | 'DIGEST' | null {
  if (!getBoolean(propsNode, 'useAuthentication', false)) return null;
  return text(propsNode, 'authenticationType').toLowerCase() === 'digest' ? 'DIGEST' : 'BASIC';
}

function senderCharset(propsNode: Record<string, unknown>): string | null {
  if (!sendsBody(propsNode) || getBoolean(propsNode, 'dataTypeBinary', false)) return null;
  const label = CHARSET_LABEL.exec(text(propsNode, 'contentType'))?.[1]?.trim();
  const charset = label ?? getString(propsNode, 'charset')?.trim() ?? null;
  if (charset !== 'NONE') return otherCharset(charset);
  // Mirth writes the file of a form itself, and Apache's client any other text.
  return sendsForm(propsNode) ? SERVER_DEFAULT : 'ISO-8859-1';
}

function senderWait(propsNode: Record<string, unknown>): AnswerWait {
  return answerWait(text(propsNode, 'socketTimeout'), DEFAULT_TIMEOUT_MS);
}

function isHeader(wanted: string): (row: readonly [string, string]) => boolean {
  return ([name]) => name.trim().toLowerCase() === wanted;
}

/** With a body, Mirth sends the Content-Type of its setting, whatever the table says; with a form, that of the table, which has no boundary (`formWarnings`). */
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
  const binaryAnswers = carriedTypes(propsNode, 'responseBinaryMimeTypes');
  if (binaryAnswers !== null) result['responseBinaryContentTypes'] = binaryAnswers;
  const contentType = getString(propsNode, 'contentType');
  const isBinary = getBoolean(propsNode, 'dataTypeBinary', false);
  const sentType = contentType && !isBinary ? labelledUtf8(contentType) : contentType;
  if (sendsForm(propsNode)) result['formParts'] = [onlyPart(sentType ?? undefined, isBinary)];
  else {
    if (sendsBinary(propsNode)) result['binary'] = true;
    if (sentType) result['contentType'] = sentType;
  }
  const signIn = senderSignIn(propsNode);
  if (signIn !== null) result['auth'] = { type: signIn, username: getString(propsNode, 'username') ?? '', password: getString(propsNode, 'password') ?? '' };
  return result;
}

function bodyChanges(propsNode: Record<string, unknown>): readonly string[] {
  const changes: string[] = [];
  if (!sendsBody(propsNode)) return changes;
  if (!sendsForm(propsNode) && /^application\/x-www-form-urlencoded/i.test(text(propsNode, 'contentType'))) {
    changes.push('sends its parameters as the body in Mirth, and GalvaniGraph would send them in the URL with its content as the body');
  }
  if (Object.entries(senderHeaders(propsNode)).filter(isHeader('content-encoding')).some(([, value]) => /^\s*(x-)?gzip\s*$/i.test(value))) {
    changes.push('compresses its content with gzip in Mirth, and GalvaniGraph would send it as it is under a header that says gzip');
  }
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

function formWarnings(propsNode: Record<string, unknown>, prefix: string): readonly string[] {
  if (!sendsForm(propsNode)) return [];
  const warnings: string[] = [];
  const contentType = text(propsNode, 'contentType');
  if (!sendsBinary(propsNode) && contentType.includes('${') && !/charset=utf-?8/i.test(contentType)) {
    warnings.push(`${prefix} sends a multipart form with a content type that a message fills. Mirth adds its charset to one without; GalvaniGraph sends UTF-8 and leaves the type as it is, so let it say charset=UTF-8`);
  }
  const fromTable = !getBoolean(propsNode, 'useHeadersVariable', false) && Object.entries(linkedMap(propsNode['headers'])).some(isHeader('content-type'));
  if (fromTable) warnings.push(`${prefix} sends its multipart form without the Content-Type of its headers, which Mirth puts on the request. GalvaniGraph names the form's own there, with the boundary that a partner needs to read it`);
  return warnings;
}

export function httpSenderWarnings(propsNode: Record<string, unknown>, destination: string, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the HTTP Sender "${destination}"`;
  const warnings = senderChanges(propsNode).map((change) => `${prefix} ${change}`);
  if (senderSignIn(propsNode) !== null && !getString(propsNode, 'username')) {
    warnings.push(`${prefix} signs in without a user name, which GalvaniGraph refuses to deploy: set one, or remove the sign-in`);
  }
  if (senderCharset(propsNode) === SERVER_DEFAULT) warnings.push(`${prefix} wrote the Mirth server's default charset (often windows-1252 on Windows before Java 18); GalvaniGraph writes UTF-8`);
  if (sendsBinary(propsNode)) warnings.push(`${prefix} decodes its content from base64. ${LENIENT_BASE64}; GalvaniGraph makes such a message an ERROR and sends nothing`);
  warnings.push(...formWarnings(propsNode, prefix));
  const binaryAnswers = binaryTypes(propsNode, 'responseBinaryMimeTypes');
  if (typeof binaryAnswers === 'string') warnings.push(`${prefix} keeps binary answers as base64 in Mirth, by ${binaryAnswers}; GalvaniGraph reads them as text until responseBinaryContentTypes is set`);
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

function sayNoCharset(propsNode: Record<string, unknown>): boolean {
  return !getBoolean(propsNode, 'responseDataTypeBinary', false)
    && answerHeaders(propsNode).some(({ name, value, lost }) => lost === null && name.toLowerCase() === 'content-type' && value.includes('${') && !/charset=utf-?8/i.test(value));
}

/** The map variable with the headers of the answer; null for none. */
function answerHeadersVariable(propsNode: Record<string, unknown>): string | null {
  const variable = getBoolean(propsNode, 'useResponseHeadersVariable', false) ? text(propsNode, 'responseHeadersVariable') : '';
  return variable === '' ? null : variable;
}

function answersBinary(propsNode: Record<string, unknown>): boolean {
  return getBoolean(propsNode, 'responseDataTypeBinary', false) && !answersNothing(propsNode);
}

function answerProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  const headers = answerHeaders(propsNode).filter(({ lost }) => lost === null).map(({ name, value }) => [name, value] as const);
  const contentType = text(propsNode, 'responseContentType');
  const variable = answersOnReceipt(propsNode) ? null : answerHeadersVariable(propsNode);
  const status = answerStatus(propsNode);
  return {
    ...(answersBinary(propsNode) ? { responseBinary: true } : {}),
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
  const binary = carriedTypes(propsNode, 'binaryMimeTypes');
  return {
    path: contextPath.startsWith('/') ? contextPath : `/${contextPath}`,
    matchSubpaths: true,
    method: [...HTTP_SOURCE_METHODS],
    ...(binary === null ? {} : { binaryContentTypes: binary }),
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
  if (typeof answerStatus(propsNode) === 'number' && !answersOnReceipt(propsNode)) {
    warnings.push(`${prefix} answers ${status} in Mirth also when the message failed; GalvaniGraph answers 500 then (errorStatusCode), so that the caller learns of it`);
  } else if (typeof answerStatus(propsNode) === 'string') {
    warnings.push(`${prefix} takes the status of its answer from a script. For a message that failed, one below 400 is answered in Mirth, and GalvaniGraph answers 500 (errorStatusCode). What a script puts in a map is lost here when that script then throws, so the caller gets 500 too; set the status in an earlier script, or do not throw after setting it`);
  }
  for (const { name, lost } of answerHeaders(propsNode)) {
    if (lost !== null) warnings.push(`${prefix} answers without the header ${name}, ${lost}`);
  }
  if (sayNoCharset(propsNode)) warnings.push(`${prefix} answers with a Content-Type that a message fills. Mirth adds its charset to one without; GalvaniGraph answers in UTF-8 and leaves the type as it is, so let it say charset=UTF-8`);
  if (answersOnReceipt(propsNode)) {
    const variable = answerHeadersVariable(propsNode);
    const early = [...(status.includes('$') ? [`the status ${status}, but 200`] : []), ...(variable === null ? [] : [`the headers in the map variable "${variable}"`])];
    warnings.push(...early.map((what) => `${prefix} answers without ${what}, because the answer goes out before any script has run`));
  }
  const charset = getBoolean(propsNode, 'responseDataTypeBinary', false) ? null : otherCharset(getString(propsNode, 'charset')?.trim() ?? null);
  if (charset !== null) warnings.push(`${prefix} answers in ${charset === SERVER_DEFAULT ? 'the Mirth server\'s default charset' : charset}; GalvaniGraph answers in UTF-8 and says so`);
  if (answersBinary(propsNode)) warnings.push(`${prefix} decodes its answer from base64. ${LENIENT_BASE64}; GalvaniGraph answers 500 (errorStatusCode) to such a one, also when it has processed the message, which the caller may then send again`);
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
  const { auth } = httpListenerAuth(propsNode);
  const prefix = `Channel "${channelName}": the HTTP Listener`;
  const warnings = [
    `${prefix} refuses (415) text that is not UTF-8 unless its charset is declared or bodyCharset is set; Mirth reads it as ISO-8859-1`,
    ...listenerChanges(propsNode).map((change) => `${prefix} ${change}`),
    ...answerWarnings(propsNode, prefix),
  ];
  if (isPlainObject(auth) && auth['type'] === 'DIGEST') {
    warnings.push(`${prefix} refuses a caller whose Digest signature is for the path without the query it asks for, is of the algorithm MD5-sess or covers the body (auth-int), all of which Mirth takes; send one request from each caller before you switch over`);
  }
  const binary = binaryTypes(propsNode, 'binaryMimeTypes');
  if (typeof binary === 'string') {
    warnings.push(`${prefix} keeps binary bodies as base64 in Mirth, by ${binary}; GalvaniGraph refuses them (415) until binaryContentTypes is set`);
  }
  const timeout = text(propsNode, 'timeout');
  if (timeout !== '' && timeout !== String(DEFAULT_TIMEOUT_MS)) {
    warnings.push(`${prefix} ${timeout === '0' ? 'never closes a connection for being without traffic' : `closes a connection after ${timeout} ms without traffic`} in Mirth, a setting GalvaniGraph does not have`);
  }
  return warnings;
}
