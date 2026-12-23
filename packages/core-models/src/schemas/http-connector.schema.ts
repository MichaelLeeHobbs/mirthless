// Defaults live here only (D-274). An unlisted key fails the deploy, except the
// keys this app's own editor used to save, which are dropped or mapped.
//
// `tls` holds certificate-store IDs. At deploy the server swaps them for PEM
// (packages/server/src/services/connector-tls-resolver.ts), so the registry
// parses with `tls` set aside and reads the PEM itself.

import { z } from 'zod/v4';
import {
  connectorPortSchema,
  MAX_TIMER_DELAY_MS,
  trimmedTextSchema,
  wholeNumberSchema,
  optionalTlsSchema,
  withoutKeys,
  sourceCommonProperties,
  destinationCommonProperties,
} from './connector-property-fields.js';
import { regexSchema } from './regex.schema.js';
import { clientTlsRefSchema, queueCharsetSchema } from './queue-connector.schema.js';

/** What an HTTP source can ask for with Digest sign-in. A destination answers these and more (D-652). */
export const DIGEST_ALGORITHMS = ['MD5', 'SHA-256'] as const;
export const DEFAULT_DIGEST_REALM = 'GalvaniGraph';

/** Where an OAuth2 server wants the client's own login: in a Basic header, or in the form that asks for the token. */
export const OAUTH2_CLIENT_AUTH = ['HEADER', 'BODY'] as const;

/** A client secret goes there, so only this computer may be asked in the clear (RFC 6749, 3.2). */
function isTokenEndpoint(text: string): boolean {
  if (!URL.canParse(text)) return false;
  const { protocol, hostname, username, password } = new URL(text);
  const isHere = hostname === 'localhost' || hostname === '[::1]' || /^127\.[\d.]+$/.test(hostname);
  return (protocol === 'https:' || (protocol === 'http:' && isHere)) && username === '' && password === '';
}

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** A source can answer a caller that asks with HEAD or OPTIONS; a destination has no use for either. */
export const HTTP_SOURCE_METHODS = [...HTTP_METHODS, 'HEAD', 'OPTIONS'] as const;
export type HttpSourceMethod = (typeof HTTP_SOURCE_METHODS)[number];

/** They say how an answer is written on the connection, or how its body is coded, which is the server's to decide. */
const SERVER_REPLY_HEADERS: ReadonlySet<string> = new Set([
  'connection', 'content-encoding', 'content-length', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export function isServerReplyHeader(name: string): boolean {
  return SERVER_REPLY_HEADERS.has(name.toLowerCase());
}

/** HTTPS takes its certificates from the store; with no scheme the destination goes by the URL. */
export const HTTP_SCHEMES = ['HTTP', 'HTTPS'] as const;
export type HttpScheme = (typeof HTTP_SCHEMES)[number];

/** A larger request body, as received or once decompressed, gets 413. */
export const DEFAULT_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** An answer near 512 MB is no longer one string in Node, least of all encrypted, and it would be lost after the partner took the message. */
export const MAX_RESPONSE_BYTES_LIMIT = 256 * 1024 * 1024;

/** A larger answer to a message, as received or once decompressed, is not stored, and makes the message an ERROR (D-474). */
export const maxResponseBytesSchema = wholeNumberSchema(1, MAX_RESPONSE_BYTES_LIMIT).default(DEFAULT_MAX_BODY_BYTES);

export function parseHeaderLines(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    const name = colon > 0 ? line.slice(0, colon).trim() : '';
    if (name.length > 0) headers[name] = line.slice(colon + 1).trim();
  }
  return headers;
}

const inUpperCase = (value: unknown): unknown => (typeof value === 'string' ? value.trim().toUpperCase() : value);

const method = z.preprocess(inUpperCase, z.enum(HTTP_METHODS)).default('POST');

const sourceMethod = z.preprocess(inUpperCase, z.enum(HTTP_SOURCE_METHODS));

/** Node refuses to write a status outside 100-999. */
const statusCode = wholeNumberSchema(100, 599);

/** Typed as `404, 409` in the editor. Never a redirect: the message did not arrive. */
const acceptedStatusCodes = z.preprocess(
  (value) => (typeof value === 'string' ? value.split(/[\s,]+/).filter((code) => code !== '') : value),
  z.array(wholeNumberSchema(400, 599)),
);

/** Values may use `${name}`. Without the empty row that the editor saved until D-651. */
const textMap = z.record(z.string(), z.string())
  .transform((entries) => Object.fromEntries(Object.entries(entries).filter(([name, value]) => name !== '' || value !== '')))
  .refine((entries) => Object.keys(entries).every((name) => name.trim() !== ''), { error: 'a value has no name' });

/** Old HTTP and FHIR forms saved headers as `Name: value` lines, read the way the editor shows them. */
export const headerMapSchema = z.preprocess((value) => (typeof value === 'string' ? parseHeaderLines(value) : value), textMap);

/** Filled for each message. */
const statusText = z.string().refine((text) => /\$\{[^{}]+\}/.test(text), { message: 'must be a status from 100 to 599, or a text with ${name}' });

/** RFC 9110: a token, and what `http.validateHeaderValue` takes, so that no value ends the header it is in. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

function headerProblem([name, value]: readonly [string, string]): string | null {
  if (!HEADER_NAME.test(name)) return `"${name}" is no name of a header`;
  if (isServerReplyHeader(name)) return `${name} is set by the server`;
  return HEADER_VALUE.test(value) ? null : `${name} holds a line break or another character that a header cannot`;
}

const replyHeaderMap = headerMapSchema.superRefine((headers, context) => {
  for (const message of Object.entries(headers).map(headerProblem)) if (message !== null) context.addIssue({ code: 'custom', message });
});

/** For the media type as a whole, without its parameters; blank for none (D-585). */
const contentTypePattern = z.string().trim().pipe(regexSchema);

/** The source's keys; the docs guard compares them with the connector reference. */
export const httpSourceObjectSchema = z.strictObject({
  host: z.string().default('0.0.0.0'),
  port: connectorPortSchema,
  /** A request path always starts with `/`, so a path without one would never match. */
  path: z.string().startsWith('/', { error: 'must start with /' }).default('/'),
  /** Also accept any path below `path`; off when absent. */
  matchSubpaths: z.boolean().optional(),
  /** One or several. */
  method: z.union([sourceMethod, z.array(sourceMethod).min(1)], { error: `must be one or several of ${HTTP_SOURCE_METHODS.join(', ')}` }).default('POST'),
  responseContentType: z.string().default('text/plain'),
  responseStatusCode: z.union([statusCode, statusText]).default(200),
  /** Values may use `${name}`. */
  responseHeaders: replyHeaderMap.optional(),
  /** The map variable in which a script puts headers of its own; blank for none. */
  responseHeadersVariable: z.string().trim().optional(),
  errorStatusCode: statusCode.default(500),
  maxBodyBytes: wholeNumberSchema(1).default(DEFAULT_MAX_BODY_BYTES),
  /**
   * For a body whose Content-Type declares no charset, except `base64`, which keeps the
   * bytes of every body. Not named `charset`: an old value saved under that legacy key
   * must not start changing how bodies are read.
   */
  bodyCharset: queueCharsetSchema,
  /** Their bodies are kept as base64, and any other is read as text. */
  binaryContentTypes: contentTypePattern.optional(),
  /** A multipart form is one JSON message of its parts (D-649). */
  readForms: z.boolean().optional(),
  /** The response is base64, and the caller gets its bytes. */
  responseBinary: z.boolean().optional(),
  /** Every credential is required: a missing one would let a request with an empty one in (#207). */
  auth: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('BASIC'), username: z.string().min(1), password: z.string().min(1) }),
    z.strictObject({ type: z.literal('TOKEN'), token: z.string().min(1) }),
    z.strictObject({
      type: z.literal('DIGEST'), username: z.string().min(1), password: z.string().min(1),
      // Clients do not agree on how a quote or a backslash in it counts for the response.
      realm: z.string().regex(/^[\x20!#-[\]-~]+$/, { error: 'must be printable ASCII without a quote or a backslash' }).default(DEFAULT_DIGEST_REALM),
      algorithm: z.enum(DIGEST_ALGORITHMS).default('MD5'),
    }),
  ]).optional(),
  scheme: z.enum(HTTP_SCHEMES).optional(),
  /** Certificate-store IDs; HTTPS needs `serverCertId` (checked when the server resolves it). */
  tls: optionalTlsSchema({
    serverCertId: z.string().optional(),
    caCertId: z.string().optional(),
    requireClientCert: z.boolean().optional(),
  }),
  ...sourceCommonProperties,
});

/** One part of a multipart form. Its texts may use `${name}`. */
const formPart = z.strictObject({
  name: z.string().refine((name) => name.trim() !== '', { error: 'a part of a form needs a name' }),
  content: z.string(),
  filename: z.string().optional(),
  contentType: z.string().optional(),
  /** The content is base64, and the partner gets its bytes. */
  base64: z.boolean().optional(),
});

/** The destination's keys; the docs guard compares them with the connector reference. */
export const httpDestinationObjectSchema = z.strictObject({
  url: trimmedTextSchema,
  method,
  headers: headerMapSchema.default({}),
  parameters: textMap.optional(),
  /** Its password may be blank: some partners take a key as the user name alone. */
  auth: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('BASIC'), username: z.string().min(1), password: z.string() }),
    z.strictObject({ type: z.literal('DIGEST'), username: z.string().min(1), password: z.string() }),
    z.strictObject({
      type: z.literal('OAUTH2'),
      endpoint: z.string().refine(isTokenEndpoint, { error: 'must be an https address without a login in it; http is only for this computer' }),
      clientId: z.string().min(1), clientSecret: z.string().min(1), scope: z.string().optional(),
      clientAuth: z.enum(OAUTH2_CLIENT_AUTH).default('HEADER'),
    }),
  ]).optional(),
  contentType: z.string().default('text/plain'),
  /** Milliseconds; 0 would abort every send at once. */
  responseTimeout: wholeNumberSchema(1, MAX_TIMER_DELAY_MS).default(30_000),
  maxResponseBytes: maxResponseBytesSchema,
  /** The content is base64, and the partner gets its bytes. */
  binary: z.boolean().optional(),
  /** With any, the body is a multipart form of these (D-650). */
  formParts: z.array(formPart).optional(),
  /** Their answers are stored as base64, and any other is read as text. */
  responseBinaryContentTypes: contentTypePattern.optional(),
  /** Refusals that count as sent, for the response transformer to judge by `statusCode` (D-582). */
  acceptedStatusCodes: acceptedStatusCodes.optional(),
  scheme: z.enum(HTTP_SCHEMES).optional(),
  /** Certificate-store IDs: a CA to trust and a client certificate for mutual TLS. */
  tls: optionalTlsSchema(clientTlsRefSchema.shape),
  ...destinationCommonProperties,
});

/** Source keys the editor saved from 2026-02 (58ab3ae) to 2026-07 (349a666). No connector read them. */
const SOURCE_LEGACY_KEYS: ReadonlySet<string> = new Set(['contextPath', 'methods', 'charset']);

/** Destination key the editor saved from 2026-03 (ea01d81) to 2026-07 (349a666). No connector read it. */
const DESTINATION_LEGACY_KEYS: ReadonlySet<string> = new Set(['charset']);

/** Inline-PEM fields of `tls` the destination editor saved on 2026-07-14 (85a4575 to 6437e13), empty unless pasted into. */
const LEGACY_PEM_KEYS = ['ca', 'cert', 'key'] as const;

/** Until D-651 the API and the import saved Basic credentials as `basicAuth`, and none were sent without a user name. The editor reads them so too. */
export function withHttpAuth(props: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const { basicAuth, ...others } = props;
  if (basicAuth === undefined) return others;
  if (typeof basicAuth !== 'object' || basicAuth === null || others['auth'] !== undefined) return props;
  return 'username' in basicAuth && basicAuth.username === '' ? others : { ...others, auth: { type: 'BASIC', ...basicAuth } };
}

/** A filled inline-PEM field is kept, so it still fails. */
function dropDestinationLegacy(value: unknown): unknown {
  const kept = withoutKeys(value, DESTINATION_LEGACY_KEYS);
  if (typeof kept !== 'object' || kept === null || Array.isArray(kept)) return kept;
  const props = withHttpAuth({ ...kept });
  const tls: unknown = props.tls;
  if (typeof tls !== 'object' || tls === null || Array.isArray(tls)) return props;
  const empty = new Set(LEGACY_PEM_KEYS.filter((key) => key in tls && ((tls as Record<string, unknown>)[key] ?? '') === ''));
  return { ...props, tls: withoutKeys(tls, empty) };
}

export const httpSourcePropertiesSchema = z.preprocess((value) => withoutKeys(value, SOURCE_LEGACY_KEYS), httpSourceObjectSchema);
export type HttpSourceProperties = z.infer<typeof httpSourceObjectSchema>;

/** Settings that a form leaves no room for, by the key to change. */
function formConflicts({ method: verb, binary, headers }: z.infer<typeof httpDestinationObjectSchema>): ReadonlyArray<readonly [string, string]> {
  const conflicts: Array<readonly [string, string]> = [];
  if (verb === 'GET') conflicts.push(['method', 'a GET sends no body, so it cannot send formParts']);
  if (binary === true) conflicts.push(['binary', 'cannot be on with formParts: set base64 on the part instead']);
  if (Object.keys(headers).some((name) => name.trim().toLowerCase() === 'content-type')) {
    conflicts.push(['headers', 'cannot set Content-Type with formParts: the form names its own']);
  }
  return conflicts;
}

export const httpDestinationPropertiesSchema = z.preprocess(dropDestinationLegacy, httpDestinationObjectSchema.superRefine((props, context) => {
  if ((props.formParts ?? []).length === 0) return;
  for (const [key, message] of formConflicts(props)) context.addIssue({ code: 'custom', path: [key], message });
}));
export type HttpDestinationProperties = z.infer<typeof httpDestinationObjectSchema>;
