// The `${...}` references in an imported connector's settings: which ones GalvaniGraph fills, and when.

import { isPlainObject } from '@galvanigraph/core-util';

/** The built-in names a destination's template fills besides map variables. */
const TEMPLATE_VALUES = ['message.encodedData', 'message.transformedData', 'message.rawData', 'messageId', 'originalFilename'] as const;
const SMTP_VALUES = ['msg', 'messageId', 'channelId', 'metaDataId'] as const;

/** Settings filled for each message, with their built-in names, by destination type; `template` is every type's. */
const PER_MESSAGE: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  HTTP: { url: [], headers: [], parameters: [] },
  SMTP: { subject: SMTP_VALUES, bodyTemplate: SMTP_VALUES, attachments: SMTP_VALUES, from: [], to: [], cc: [], bcc: [] },
  CHANNEL: { targetChannelId: [] },
  DATABASE: { query: [] },
};

/** Of those, the ones that decide where the message goes: a send whose message cannot fill one is refused (D-482). */
const ADDRESSES: Readonly<Record<string, readonly string[]>> = {
  HTTP: ['url', 'parameters'],
  SMTP: ['from', 'to', 'cc', 'bcc'],
  CHANNEL: ['targetChannelId'],
};

/** In the path or query of a URL, GalvaniGraph percent-encodes a value and Mirth does not. */
function fillsPathOrQuery(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const afterScheme = url.replace(/^[^/?#]*:\/\//, '');
  const hostEnd = afterScheme.search(/[/?#]/);
  return hostEnd !== -1 && afterScheme.includes('${', hostEnd);
}

/** Names Mirth's template engine defines itself, so a map variable of that name is not what Mirth put there. */
const MIRTH_BUILT_INS: ReadonlySet<string> = new Set([
  'date', 'DATE', 'COUNT', 'UUID', 'SYSTIME', 'HASH', 'XmlUtil', 'JsonUtil', 'maps', 'message', 'channelName', 'channelId', 'originalFilename', 'DICOMMESSAGE',
]);

/** Filled by their own rule, which the deploy checks, or code, where `${...}` is a template literal. */
const CHECKED_ELSEWHERE: ReadonlySet<string> = new Set(['script', 'outputPattern', 'fileNameTemplate']);

// Neither brace inside, so a text of many `${` is read once, not once for each.
const REFERENCE = /\$(!?)\{([^{}]*)\}/g;
/** The texts Mirth's template engine also reads `$name` and `#if(...)` in. Not SQL, nor settings that can hold a password. */
const TEMPLATE_TEXTS: ReadonlySet<string> = new Set(['template', 'subject', 'bodyTemplate', 'attachments']);
const BARE_OR_DIRECTIVE = /\$!?[A-Za-z_]\w*|#(?:if|elseif|else|end|set|foreach|parse|include|macro|stop|break)\b/g;
/** A name a script can have put in a map, and the only form a SQL parameter has. */
const VARIABLE = /^[A-Za-z_]\w*$/;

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

/** The built-in names of a setting filled for each message; null for one read once, at deploy. */
function perMessageValues(connector: ImportedConnector, key: string): readonly string[] | null {
  if (connector.direction === 'source') return connector.type === 'DATABASE' && key === 'updateQuery' ? [] : null;
  if (key === 'template') return TEMPLATE_VALUES;
  return PER_MESSAGE[connector.type]?.[key] ?? null;
}

function fillable(reference: Reference, builtIns: readonly string[]): boolean {
  if (reference.quiet) return false;
  if (builtIns.includes(reference.name)) return true;
  return VARIABLE.test(reference.name) && !MIRTH_BUILT_INS.has(reference.name);
}

/** SQL is never filled from the configuration map, and only `updateQuery` and a writer's `query` bind parameters. */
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
      else add(!reference.quiet && ADDRESSES[connector.type]?.includes(key) === true ? refused : unfilled, reference.text, key);
    }
  }
  const prefix = `Channel "${channelName}": the ${connector.label} uses`;
  const warnings: string[] = [];
  if (unfilled.size > 0) {
    warnings.push(`${prefix} ${named(unfilled)}, which GalvaniGraph cannot fill and sends as written; where Mirth filled it, set a map variable in a script and write it \${name}`);
  }
  if (refused.size > 0) {
    warnings.push(`${prefix} ${named(refused)}, which GalvaniGraph fills only when it names a configuration map entry, and otherwise every send is an error; where Mirth filled it, set a map variable in a script and write it \${name}`);
  }
  if (connector.type === 'HTTP' && connector.direction === 'destination' && fillsPathOrQuery(connector.properties['url'])) {
    warnings.push(`${prefix} \${...} in the path or query of its URL, where GalvaniGraph percent-encodes the value and Mirth puts it in as it is: take out encoding that a script does itself, and give a value that holds several path parts or parameters a \${...} for each`);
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
