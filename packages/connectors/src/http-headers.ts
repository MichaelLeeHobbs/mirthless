import type * as http from 'node:http';

/** By the header's name in lower case; one that came more than once is a list, in the order it came. */
export type HeaderValues = Readonly<Record<string, string | readonly string[]>>;

/** Of a request: what lets its sender in. */
const REQUEST_CREDENTIALS: ReadonlySet<string> = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key']);

/** Of an answer: a session of this server at the partner. Scripts can store what they read. */
const ANSWER_CREDENTIALS: ReadonlySet<string> = new Set(['set-cookie']);

/** What scripts read in place of a credential. */
export const REDACTED = '[redacted]';

export function oneOrList(values: readonly string[]): string | readonly string[] {
  return values.length === 1 ? (values[0] ?? '') : values;
}

function headerValues({ headersDistinct }: Pick<http.IncomingMessage, 'headersDistinct'>, credentials: ReadonlySet<string>): HeaderValues {
  return Object.fromEntries(Object.entries(headersDistinct).map(([name, values = []]) =>
    [name, credentials.has(name) ? REDACTED : oneOrList(values)]));
}

/**
 * The source map is stored with the message and shown in the message browser. The
 * header name is kept so a script can still tell that a credential was sent.
 */
export function requestHeaders(request: http.IncomingMessage): HeaderValues {
  return headerValues(request, REQUEST_CREDENTIALS);
}

export function answerHeaders(answer: http.IncomingMessage): HeaderValues {
  return headerValues(answer, ANSWER_CREDENTIALS);
}

/** With its cookies: for a script that made the request itself. Nothing here may store it. */
export function answerHeadersWithCookies(answer: http.IncomingMessage): HeaderValues {
  return headerValues(answer, new Set());
}
