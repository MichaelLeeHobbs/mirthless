// The `${...}` references in an imported connector's settings: which ones GalvaniGraph fills, and when.

import { isPlainObject } from '@galvanigraph/core-util';

/** The built-in names a destination's template fills besides map variables. */
const TEMPLATE_VALUES = ['message.encodedData', 'message.transformedData', 'message.rawData', 'messageId', 'originalFilename'] as const;
const MESSAGE_VALUES = ['msg', 'messageId', 'channelId', 'metaDataId'] as const;

/** Settings filled for each message, with their built-in names, by destination type; `template` is every type's. */
const PER_MESSAGE: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  HTTP: { url: [], headers: [], parameters: [], formParts: MESSAGE_VALUES },
  SMTP: { subject: MESSAGE_VALUES, bodyTemplate: MESSAGE_VALUES, attachments: MESSAGE_VALUES, from: [], to: [], cc: [], bcc: [] },
  CHANNEL: { targetChannelId: [] },
  DATABASE: { query: ['messageId', 'channelId', 'metaDataId', 'dataType', 'content'] },
};

/** Of those, the ones a send is refused for when its message cannot fill one: where the message goes (D-482), and SQL (D-485). */
const REFUSED_UNFILLED: Readonly<Record<string, readonly string[]>> = {
  HTTP: ['url', 'parameters'],
  SMTP: ['from', 'to', 'cc', 'bcc'],
  CHANNEL: ['targetChannelId'],
  DATABASE: ['query'],
};

/** A value that starts a URL goes in as it is, as in Mirth. Any other is kept in its part of the URL (D-482). */
function fillsPartOfUrl(url: unknown): boolean {
  return typeof url === 'string' && url.trimStart().includes('${', 1);
}

/** Names Mirth's template engine defines itself, so a map variable of that name is not what Mirth put there. */
const MIRTH_BUILT_INS: ReadonlySet<string> = new Set([
  'date', 'DATE', 'COUNT', 'UUID', 'SYSTIME', 'HASH', 'XmlUtil', 'JsonUtil', 'maps', 'message', 'channelName', 'channelId', 'originalFilename', 'DICOMMESSAGE',
]);

/** Filled by their own rule, which the deploy checks, or code, where `${...}` is a template literal. */
const CHECKED_ELSEWHERE: ReadonlySet<string> = new Set(['script', 'outputPattern', 'fileNameTemplate', 'updateQuery']);

// Neither brace inside, so a text of many `${` is read once, not once for each.
const REFERENCE = /\$(!?)\{([^{}]*)\}/g;
/** The texts Mirth's template engine also reads `$name` and `#if(...)` in. Not SQL, nor settings that can hold a password. */
const TEMPLATE_TEXTS: ReadonlySet<string> = new Set(['template', 'subject', 'bodyTemplate', 'attachments', 'formParts']);
const BARE_OR_DIRECTIVE = /\$!?[A-Za-z_]\w*|#(?:if|elseif|else|end|set|foreach|parse|include|macro|stop|break)\b/g;
/** A name a script can have put in a map. Mirth's template engine is set to allow a hyphen in one. */
const VARIABLE = /^[A-Za-z_][\w-]*$/;

interface Reference {
  readonly text: string;
  readonly name: string;
  /** Velocity's quiet form, `$!{name}`, which GalvaniGraph sends as written. */
  readonly quiet: boolean;
}

/** The values inside a list or map; anything else as it is. */
function inner(value: unknown): readonly unknown[] {
  return Array.isArray(value) || isPlainObject(value) ? Object.values(value) : [value];
}

/** Connector settings are text, or lists and maps of it, at most two levels deep. */
function texts(value: unknown): readonly string[] {
  return inner(value).flatMap(inner).filter((text) => typeof text === 'string');
}

function references(value: unknown): readonly Reference[] {
  return texts(value).flatMap((text) =>
    Array.from(text.matchAll(REFERENCE), (m) => ({ text: m[0], name: (m[2] ?? '').trim(), quiet: m[1] === '!' })));
}

export interface ImportedConnector {
  readonly type: string;
  readonly direction: 'source' | 'destination';
  /** As warnings name it: `TCP Sender "Out"`. */
  readonly label: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

/** What a source answers its sender with, from the variables of the message. */
const ANSWER_KEYS: ReadonlySet<string> = new Set(['responseStatusCode', 'responseHeaders']);

/** The built-in names of a setting filled for each message; null for one read once, at deploy. */
function perMessageValues(connector: ImportedConnector, key: string): readonly string[] | null {
  if (connector.direction === 'source') return connector.type === 'HTTP' && ANSWER_KEYS.has(key) ? [] : null;
  if (key === 'template') return TEMPLATE_VALUES;
  return PER_MESSAGE[connector.type]?.[key] ?? null;
}

function fillable(reference: Reference, builtIns: readonly string[]): boolean {
  if (reference.quiet) return false;
  return builtIns.includes(reference.name) || isVariableName(reference.name);
}

/** A name that Mirth takes from a map, and not from its template engine. */
export function isVariableName(name: string): boolean {
  return VARIABLE.test(name) && !MIRTH_BUILT_INS.has(name);
}

/** `$name` and `$!{name}` are read too, but `$name.x`, `$name[0]` and `$name(` are code. */
const VARIABLE_REFERENCE = /\$!?(?:\{([\w-]+)\}|([A-Za-z_][\w-]*)(?![\w([-]|\.[A-Za-z_]))/g;
/** What Mirth's template engine works out, unlike the dollar of a price. */
const CODE = /\$!?[A-Za-z_{]|#[A-Za-z{]/;

/** The same text with its variables as `${name}`; null when Mirth's template engine works out more than a variable. */
export function asPlaceholders(value: string): string | null {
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

/** SQL is never filled from the configuration map, and only a reader's `updateQuery` and a writer's `query` bind parameters. */
function isFixedSql(connector: ImportedConnector, key: string): boolean {
  return connector.type === 'DATABASE' && key === 'selectQuery';
}

export function referenceNames(text: string): readonly string[] {
  return references(text).filter((r) => !r.quiet).map((r) => r.name);
}

/** References in no form GalvaniGraph reads: Velocity's own, and any in the name of a header or parameter. */
function neverFilled(connector: ImportedConnector, key: string, value: unknown): readonly string[] {
  const velocity = connector.direction === 'destination' && TEMPLATE_TEXTS.has(key)
    ? texts(value).flatMap((text) => Array.from(text.matchAll(BARE_OR_DIRECTIVE), (m) => m[0])) : [];
  const names = isPlainObject(value) ? references(Object.keys(value)).map((r) => r.text) : [];
  return [...velocity, ...names];
}

function named(found: ReadonlyMap<string, ReadonlySet<string>>): string {
  return [...found].map(([text, keys]) => `${text} (${[...keys].join(', ')})`).join(', ');
}

function add(found: Map<string, Set<string>>, text: string, key: string): void {
  const keys = found.get(text) ?? new Set<string>();
  found.set(text, keys.add(key));
}

/** The text never quotes a setting, which can hold credentials, only its references. */
export function referenceWarnings(connector: ImportedConnector, channelName: string): string[] {
  const unfilled = new Map<string, Set<string>>();
  const refused = new Map<string, Set<string>>();
  const atDeploy = new Map<string, Set<string>>();
  for (const [key, value] of Object.entries(connector.properties)) {
    if (CHECKED_ELSEWHERE.has(key)) continue;
    for (const text of neverFilled(connector, key, value)) add(unfilled, text, key);
    const builtIns = perMessageValues(connector, key);
    for (const reference of references(value)) {
      if (builtIns === null && !isFixedSql(connector, key) && !reference.quiet) add(atDeploy, reference.text, key);
      else if (builtIns !== null && fillable(reference, builtIns)) continue;
      else add(!reference.quiet && REFUSED_UNFILLED[connector.type]?.includes(key) === true ? refused : unfilled, reference.text, key);
    }
  }
  const prefix = `Channel "${channelName}": the ${connector.label} uses`;
  const warnings: string[] = [];
  if (unfilled.size > 0) {
    warnings.push(`${prefix} ${named(unfilled)}, which GalvaniGraph cannot fill and sends as written; where Mirth filled it, set a map variable in a script and write it \${name}`);
  }
  if (refused.size > 0) {
    // SQL is never filled from the configuration map.
    const filled = connector.type === 'DATABASE' ? 'cannot fill, so every send is an error' : 'fills only when it names a configuration map entry, and otherwise every send is an error';
    warnings.push(`${prefix} ${named(refused)}, which GalvaniGraph ${filled}; where Mirth filled it, set a map variable in a script and write it \${name}`);
  }
  if (connector.type === 'HTTP' && connector.direction === 'destination' && fillsPartOfUrl(connector.properties['url'])) {
    warnings.push(`${prefix} \${...} after the start of its URL, where Mirth puts a value in as it is. GalvaniGraph percent-encodes one from a message in the path or query, and makes the send an error when one in the host holds a /, ? or @: take out encoding that a script does itself, and give a value that holds a host and a path, or several path parts or parameters, a \${...} for each`);
  }
  if (atDeploy.size > 0) {
    warnings.push(`${prefix} ${named(atDeploy)}, which GalvaniGraph fills only from the configuration map at deploy, never from a message or script; add the entries first`);
  }
  return warnings;
}

/** A text with Mirth's names for some values changed to GalvaniGraph's. Any other `${...}` stays as written. */
export function renameReferences(text: string, names: Readonly<Record<string, string>>): string {
  return text.replace(/\$\{([^{}]*)\}/g, (whole, raw: string) => {
    const name = raw.trim();
    return Object.hasOwn(names, name) ? '${' + String(names[name]) + '}' : whole;
  });
}
