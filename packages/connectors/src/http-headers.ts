import type * as http from 'node:http';

/** By the header's name in lower case; one that came more than once is a list, in the order it came. */
export type HeaderValues = Readonly<Record<string, string | readonly string[]>>;

/** Of an answer: a session of this server at the partner. Scripts can store what they read. */
const ANSWER_CREDENTIALS: ReadonlySet<string> = new Set(['set-cookie']);

/** What scripts read in place of a credential. */
export const REDACTED = '[redacted]';

export function headerValues({ headersDistinct }: Pick<http.IncomingMessage, 'headersDistinct'>, credentials: ReadonlySet<string>): HeaderValues {
  return Object.fromEntries(Object.entries(headersDistinct).map(([name, values = []]) =>
    [name, credentials.has(name) ? REDACTED : values.length === 1 ? (values[0] ?? '') : values]));
}

export function answerHeaders(answer: http.IncomingMessage): HeaderValues {
  return headerValues(answer, ANSWER_CREDENTIALS);
}
