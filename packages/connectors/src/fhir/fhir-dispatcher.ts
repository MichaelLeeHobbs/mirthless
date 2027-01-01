import { STATUS_CODES } from 'node:http';
import { isPlainObject, tryCatch, type Result } from '@galvanigraph/core-util';
import { fillUrl } from '../address.js';
import { attemptSend, fillVariables, variableNames, type DestinationConnectorRuntime, type ConnectorMessage, type ConnectorResponse, UnsendableError } from '../base.js';
import { exchange, type Answer } from '../http-exchange.js';
import { createConnectorLogger, type ConnectorLogger } from '../logger.js';
import { redirectMessage } from '../redirect.js';

const FHIR_AUTH_TYPE = {
  NONE: 'NONE',
  BASIC: 'BASIC',
  BEARER: 'BEARER',
  API_KEY: 'API_KEY',
} as const;
type FhirAuthType = typeof FHIR_AUTH_TYPE[keyof typeof FHIR_AUTH_TYPE];

export { FHIR_AUTH_TYPE };
export type { FhirAuthType };

export interface FhirAuthConfig {
  readonly username?: string | undefined;
  readonly password?: string | undefined;
  readonly token?: string | undefined;
  readonly headerName?: string | undefined;
  readonly apiKey?: string | undefined;
}

export interface FhirDispatcherConfig {
  readonly baseUrl: string;
  readonly resourceType: string;
  readonly method: 'POST' | 'PUT';
  readonly authType: FhirAuthType;
  readonly authConfig: FhirAuthConfig;
  readonly format: 'json' | 'xml';
  readonly timeout: number;
  readonly maxResponseBytes: number;
  readonly headers: Readonly<Record<string, string>>;
}

export class FhirDispatcher implements DestinationConnectorRuntime {
  private readonly config: FhirDispatcherConfig;
  private readonly logger: ConnectorLogger;
  private started = false;

  constructor(config: FhirDispatcherConfig, logger?: ConnectorLogger) {
    this.config = config;
    this.logger = logger ?? createConnectorLogger('FHIR');
  }

  async onDeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      if (!this.config.baseUrl) throw new Error('FHIR base URL is required');
      // Not quoted in the error: it may hold credentials. One with `${name}` is filled per message.
      if (!this.config.baseUrl.includes('${')) {
        if (!URL.canParse(this.config.baseUrl)) throw new Error('Invalid base URL');
        if (/[?#]/.test(this.config.baseUrl)) throw new Error('The base URL cannot hold a ? or #: the resource type comes after it');
      }
      if (!this.config.resourceType) throw new Error('FHIR resource type is required');
      validateAuth(this.config.authType, this.config.authConfig);
    });
  }

  async onStart(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = true;
    });
  }

  variablesUsed(): readonly string[] {
    return variableNames([this.config.baseUrl, ...Object.values(this.config.headers)]);
  }

  async send(message: ConnectorMessage, signal: AbortSignal): Promise<Result<ConnectorResponse>> {
    return attemptSend(async () => {
      if (!this.started) throw new Error('Dispatcher not started');
      if (signal.aborted) throw new Error('Send aborted');

      // No retry can change the message or the setting, and a queue would wait behind it for ever (D-401).
      const resourceId = this.config.method === 'PUT' ? extractResourceId(message.content, this.config.format) : undefined;
      const refused = refusedContent(message.content, resourceId, this.config);
      if (refused !== null) return { status: 'ERROR' as const, content: '', errorMessage: `${refused}, so nothing was sent`, final: true as const };

      return exchange({ ...this.request(message, resourceId), method: this.config.method, body: message.content }, {
        message,
        logger: this.logger,
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.config.timeout)]),
        maxResponseBytes: this.config.maxResponseBytes,
      }, (answer) => this.outcomeOf(answer, message));
    });
  }

  private outcomeOf({ status, location, content }: Answer, message: ConnectorMessage): ConnectorResponse {
    if (status >= 200 && status < 300) return { status: 'SENT', content };
    if (status < 300 || status >= 400) return { status: 'ERROR', content, errorMessage: statusMessage(status) };
    const target = withoutId(location, extractResourceId(message.content, this.config.format));
    return { status: 'ERROR', content, errorMessage: redirectMessage(status, target) };
  }

  private request(message: ConnectorMessage, resourceId: string | undefined): { readonly url: URL; readonly headers: Record<string, string> } {
    const url = fhirAddress(this.config.baseUrl, message, this.config.resourceType, resourceId);
    const headers = buildHeaders({
      ...this.config,
      headers: Object.fromEntries(Object.entries(this.config.headers).map(([name, value]) => [name, fillVariables(value, message)])),
    });
    return { url, headers };
  }

  async onStop(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onHalt(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }

  async onUndeploy(): Promise<Result<void>> {
    return tryCatch(async () => {
      this.started = false;
    });
  }
}

/** A resource type as FHIR names one; a setting of another form is an operation or a path, such as `$process-message`. */
const RESOURCE_TYPE_RE = /^[A-Z][A-Za-z]+$/;

const FHIR_NAMESPACE = 'http://hl7.org/fhir';

/**
 * The root start tag of an XML resource is looked for in this much of the content. Message content comes from
 * outside: the scan is linear, and bounded so that no content can make it slow.
 */
const XML_HEAD_CHARS = 8_192;
const XML_NAME_CHAR_RE = /[\w.:-]/;
/** An attribute that declares a namespace: `xmlns` or `xmlns:<prefix>`, and its quoted value. */
const XMLNS_RE = /(?:^|\s)xmlns(?::([\w.-]+))?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function withoutMark(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content;
}

/** The resource's own type, or null when the content is not a FHIR resource in that format. */
export function resourceTypeOf(content: string, format: 'json' | 'xml'): string | null {
  const text = withoutMark(content);
  if (format === 'xml') return xmlRootType(text.slice(0, XML_HEAD_CHARS));
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed)) return null;
    const type = parsed['resourceType'];
    return typeof type === 'string' && RESOURCE_TYPE_RE.test(type) ? type : null;
  } catch {
    return null;
  }
}

/** What is no element, and may hold what looks like one. */
const XML_NO_ELEMENT = [['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']] as const;

/** Where what starts at `at` ends, when it is no element: null when it is one, -1 when it has no end. */
function noElementEnd(text: string, at: number): number | null {
  const found = XML_NO_ELEMENT.find(([open]) => text.startsWith(open, at));
  if (found === undefined) return null;
  const end = text.indexOf(found[1], at + found[0].length);
  return end === -1 ? -1 : end + found[1].length;
}

/** The root element's name when it is in the FHIR namespace, after white space, the XML declaration and comments. */
function xmlRootType(head: string): string | null {
  let at = 0;
  for (;;) {
    while (at < head.length && /\s/.test(head[at] ?? '')) at += 1;
    const end = noElementEnd(head, at);
    if (end === null) break;
    if (end === -1 || head.startsWith('<![CDATA[', at)) return null;
    at = end;
  }
  if (head[at] !== '<') return null;
  let nameEnd = at + 1;
  while (nameEnd < head.length && XML_NAME_CHAR_RE.test(head[nameEnd] ?? '')) nameEnd += 1;
  const tagEnd = head.indexOf('>', nameEnd);
  if (tagEnd === -1) return null;
  const [prefix, name] = splitQName(head.slice(at + 1, nameEnd));
  if (!RESOURCE_TYPE_RE.test(name)) return null;
  for (const [, declaredPrefix, double, single] of head.slice(nameEnd, tagEnd).matchAll(XMLNS_RE)) {
    if (declaredPrefix === prefix && (double ?? single) === FHIR_NAMESPACE) return name;
  }
  return null;
}

function splitQName(qname: string): [string | undefined, string] {
  const colon = qname.indexOf(':');
  return colon === -1 ? [undefined, qname] : [qname.slice(0, colon), qname.slice(colon + 1)];
}

/** Why the content is not sent, without a word of it (D-416), or null: a server takes the type in the URL as given and may store content that is no FHIR. */
function refusedContent(content: string, resourceId: string | undefined, config: Pick<FhirDispatcherConfig, 'format' | 'resourceType' | 'method'>): string | null {
  const type = resourceTypeOf(content, config.format);
  if (type === null) return `The message is not a FHIR resource in ${config.format.toUpperCase()}`;
  if (RESOURCE_TYPE_RE.test(config.resourceType) && type !== config.resourceType) {
    return `The message is a FHIR resource of another type than ${config.resourceType}, which this destination sends`;
  }
  // R4 servers reject a bare `PUT /{type}`: an update targets /{type}/{id}.
  if (config.method === 'PUT') {
    if (resourceId === undefined) return 'The resource has no usable id of its own, which FHIR PUT requires';
    if (!isResourceId(resourceId)) return 'The resource id is not one a FHIR address can hold (letters, digits, "-" and ".", at most 64, and not "." or "..")';
  }
  return null;
}

/** The FHIR spec's logical id grammar, but for `.` and `..`: in a URL those are steps of the path (RFC 3986 5.2.4). */
function isResourceId(id: string): boolean {
  return /^[A-Za-z0-9\-.]{1,64}$/.test(id) && id !== '.' && id !== '..';
}

/** What is at `path` under the base URL. Test Connection asks this too, so that it fails where every send does. */
export function fhirAddress(baseUrl: string, message: Pick<ConnectorMessage, 'variables'>, path: string, resourceId?: string): URL {
  const base = fillUrl(baseUrl, message);
  if (/[?#]/.test(base)) throw new UnsendableError('The base URL holds a ? or #, so the resource type would not be in its path; nothing was sent');
  const url = new URL(buildFhirUrl(base, path, resourceId));
  if (url.username !== '' || url.password !== '') {
    throw new Error('The base URL holds a user name or password. Take them out of it and use the destination\'s authentication settings.');
  }
  return url;
}

/** The id comes from message content: validated so that it is one step of the path, whatever the content says. */
export function buildFhirUrl(baseUrl: string, resourceType: string, resourceId?: string): string {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  if (resourceId !== undefined) {
    if (!isResourceId(resourceId)) {
      throw new Error('Invalid FHIR resource id');
    }
    return `${base}/${resourceType}/${resourceId}`;
  }
  return `${base}/${resourceType}`;
}

/** With the standard text for the status: the server's own can quote the message. */
function statusMessage(status: number): string {
  const standard = STATUS_CODES[status];
  return `FHIR ${String(status)}${standard === undefined ? '' : `: ${standard}`}`;
}

/** A server that redirects often names the address of the resource, which holds the id: message content. */
function withoutId(location: string | null, resourceId: string | undefined): string | null {
  if (location === null || resourceId === undefined) return location;
  const host = /^(?:https?:)?\/\/[^/?#]*/i.exec(location)?.[0] ?? '';
  return host + location.slice(host.length).replaceAll(resourceId, '{id}');
}

/** Where the tag at `at` ends, past any `>` in a quoted value. -1 when it does not. */
function tagEnd(text: string, at: number): number {
  let quote = '';
  for (let i = at; i < text.length; i += 1) {
    const character = text[i] ?? '';
    if (quote !== '') {
      if (character === quote) quote = '';
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return i;
    }
  }
  return -1;
}

const XML_ATTRIBUTE_RE = /\s([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

type Attributes = ReadonlyMap<string, string>;

function attributesOf(tag: string): Attributes {
  return new Map([...tag.matchAll(XML_ATTRIBUTE_RE)].map(([, name, double, single]) => [name ?? '', double ?? single ?? '']));
}

function declarationOf(prefix: string | undefined): string {
  return prefix === undefined ? 'xmlns' : `xmlns:${prefix}`;
}

interface XmlRoot {
  readonly attributes: Attributes;
  readonly namespace: string | undefined;
}

function rootOf(tag: string): XmlRoot {
  const attributes = attributesOf(tag);
  const [prefix] = splitQName(tagName(tag));
  return { attributes, namespace: attributes.get(declarationOf(prefix)) };
}

/** The value of an `id` in the root's own namespace, or null when the tag is something else. */
function ownId(tag: string, root: XmlRoot): string | null {
  const [prefix, name] = splitQName(tagName(tag));
  if (name !== 'id') return null;
  const own = attributesOf(tag);
  const declaration = declarationOf(prefix);
  if ((own.get(declaration) ?? root.attributes.get(declaration)) !== root.namespace) return null;
  return own.get('value') ?? '';
}

function tagName(tag: string): string {
  return /^[^\s/]*/.exec(tag)?.[0] ?? '';
}

/**
 * The value of the root element's own `id`: a resource inside it has one of its own. One pass, whatever the
 * content: message content comes from outside.
 */
function xmlResourceId(text: string): string | undefined {
  let depth = 0;
  let root: XmlRoot | null = null;
  for (let at = text.indexOf('<'); at !== -1; at = text.indexOf('<', at)) {
    const after = noElementEnd(text, at);
    const end = after === null ? tagEnd(text, at) : after - 1;
    if (end < 0) return undefined;
    const tag = text.slice(at + 1, end);
    at = end + 1;
    if (after !== null) continue;
    root ??= rootOf(tag);
    const id = depth === 1 ? ownId(tag, root) : null;
    if (id !== null) return id || undefined;
    if (tag.startsWith('/')) depth -= 1;
    else if (!tag.endsWith('/')) depth += 1;
    if (depth === 0) return undefined;
  }
  return undefined;
}

/** The id of the resource itself, never of one that is contained in it. */
export function extractResourceId(content: string, format: 'json' | 'xml'): string | undefined {
  if (format === 'json') {
    try {
      const parsed = JSON.parse(withoutMark(content)) as { id?: unknown };
      return typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined;
    } catch {
      return undefined;
    }
  }
  return xmlResourceId(content);
}

export function buildHeaders(config: FhirDispatcherConfig): Record<string, string> {
  const contentType = config.format === 'json'
    ? 'application/fhir+json'
    : 'application/fhir+xml';

  const accept = config.format === 'json'
    ? 'application/fhir+json'
    : 'application/fhir+xml';

  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Accept': accept,
    ...config.headers,
  };

  const auth = config.authConfig;
  switch (config.authType) {
    case FHIR_AUTH_TYPE.BASIC:
      if (auth.username && auth.password) {
        headers['Authorization'] = `Basic ${btoa(`${auth.username}:${auth.password}`)}`;
      }
      break;
    case FHIR_AUTH_TYPE.BEARER:
      if (auth.token) {
        headers['Authorization'] = `Bearer ${auth.token}`;
      }
      break;
    case FHIR_AUTH_TYPE.API_KEY:
      if (auth.headerName && auth.apiKey) {
        headers[auth.headerName] = auth.apiKey;
      }
      break;
    case FHIR_AUTH_TYPE.NONE:
      break;
  }

  return headers;
}

function validateAuth(authType: FhirAuthType, authConfig: FhirAuthConfig): void {
  switch (authType) {
    case FHIR_AUTH_TYPE.BASIC:
      if (!authConfig.username || !authConfig.password) {
        throw new Error('Basic auth requires username and password');
      }
      break;
    case FHIR_AUTH_TYPE.BEARER:
      if (!authConfig.token) {
        throw new Error('Bearer auth requires a token');
      }
      break;
    case FHIR_AUTH_TYPE.API_KEY:
      if (!authConfig.headerName || !authConfig.apiKey) {
        throw new Error('API key auth requires headerName and apiKey');
      }
      break;
    case FHIR_AUTH_TYPE.NONE:
      break;
  }
}
