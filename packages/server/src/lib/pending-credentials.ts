import { isDeepStrictEqual } from 'node:util';
import { isPlainObject } from '@galvanigraph/core-util';
import type { PendingCredentials } from '../db/schema/channels.js';
import { holdsRedacted, REDACTED, redactConnectorProperties, stripRedactedProperties } from './secret-redaction.js';

type Properties = Readonly<Record<string, unknown>>;

export interface Connector {
  readonly connectorType: string;
  readonly properties: Properties;
}

function headerName(line: string): string {
  return line.slice(0, Math.max(line.indexOf(':'), 0)).trim().toLowerCase();
}

function headerLines(headers: unknown): readonly string[] {
  if (typeof headers === 'string' && headers !== '') return headers.split('\n');
  return isPlainObject(headers) ? Object.entries(headers).map(([name, value]) => `${name}: ${String(value)}`) : [];
}

interface Filled {
  readonly value: unknown;
  readonly missing: unknown;
}

function fillMap(now: Properties, named: readonly string[]): Filled {
  const missing = Object.fromEntries(named.map((line) => [line.slice(0, line.indexOf(':')).trim(), REDACTED]));
  return { value: { ...now, ...missing }, missing };
}

/** By name: the editor saves headers that came as text as a map. */
function fillHeaders(masks: unknown, now: unknown): Filled {
  const lines = headerLines(masks);
  const linesNow = headerLines(now);
  const names = linesNow.map(headerName);
  const isMissing = (line: string): boolean => line.includes(REDACTED) && !(headerName(line) === '' ? linesNow.includes(line) : names.includes(headerName(line)));
  // A line without a name is kept only in the text it came in: nothing could tell that somebody has replaced it.
  const named = lines.filter((line) => isMissing(line) && headerName(line) !== '');
  if (isPlainObject(now)) return fillMap(now, named);
  const missing = lines.map((line) => (isMissing(line) ? line : line.replace(REDACTED, ''))).join('\n');
  // In the order of the file, or two servers would undo each other's at every export.
  if (isDeepStrictEqual(lines.filter((line) => !isMissing(line)).map(headerName), names)) {
    const rest = linesNow.values();
    return { value: lines.map((line) => (isMissing(line) ? line : rest.next().value)).join('\n'), missing };
  }
  return { value: [...linesNow, ...named].join('\n'), missing };
}

/** A list is taken whole: its entries have no identity to match by, as in stripRedactedProperties. */
function isListAsImported(masks: unknown, now: unknown): boolean {
  return Array.isArray(masks) && isDeepStrictEqual(stripRedactedProperties({ masks }), stripRedactedProperties({ masks: now }));
}

/**
 * Puts each mask into `root` whose credential is missing there, and returns those. It is missing while its own
 * setting is absent and what held it is there: an empty one was entered as such.
 */
function fillMissing(settings: Properties, root: Record<string, unknown>): Record<string, unknown> {
  const missing: Record<string, unknown> = {};
  const stack: Array<[Properties, Record<string, unknown>, Record<string, unknown>]> = [[settings, root, missing]];
  while (stack.length > 0) {
    const [masks, now, left] = stack.pop()!;
    for (const [key, mask] of Object.entries(masks)) {
      const value = now[key];
      if (!Object.hasOwn(now, key)) {
        if (typeof mask === 'string' && holdsRedacted({ [key]: mask })) now[key] = left[key] = mask;
      } else if (now === root && key === 'headers' && (typeof value === 'string' || isPlainObject(value))) {
        const filled = fillHeaders(mask, value);
        now[key] = filled.value;
        left[key] = filled.missing;
      } else if (isPlainObject(mask) && isPlainObject(value)) {
        const inner: Record<string, unknown> = {};
        left[key] = inner;
        stack.push([mask, value, inner]);
      } else if (isListAsImported(mask, value) && !isDeepStrictEqual(mask, value)) {
        now[key] = left[key] = mask;
      }
    }
  }
  return missing;
}

/**
 * The settings for an export, with a mask also for each credential that is still missing. Without it, the
 * file of a server that has never had the credential would take it away where there is one.
 */
export function maskedProperties(stored: Connector, pending: PendingCredentials | null): Record<string, unknown> {
  const root = redactConnectorProperties(stored.properties);
  if (pending?.connectorType === stored.connectorType) fillMissing(pending.settings, root);
  return root;
}

/** `stored`: the settings that an import made of `file`. Null: they have every credential that the file has a mask for. */
export function pendingCredentials(file: Connector, stored: Properties): PendingCredentials | null {
  // Masked again: a file that somebody wrote can have one credential of a setting in clear.
  const missing = fillMissing(redactConnectorProperties(file.properties), redactConnectorProperties(stored));
  const left = Object.entries(missing).filter(([key, value]) => holdsRedacted({ [key]: value }));
  return left.length === 0 ? null : { connectorType: file.connectorType, settings: Object.fromEntries(left) };
}

function maskCount(masked: unknown): number {
  return JSON.stringify(masked ?? null).split(REDACTED).length - 1;
}

/** What the masks of a text stand for. */
function hiddenBy(masked: string, text: string): readonly string[] {
  const [first, ...rest] = masked.split(REDACTED);
  let at = first!.length;
  return rest.map((next, i) => {
    const end = i === rest.length - 1 ? text.length - next.length : text.indexOf(next, at);
    const hidden = text.slice(at, end);
    at = end + next.length;
    return hidden;
  });
}

function hiddenHeaders(masked: unknown, now: unknown): ReadonlyArray<readonly [string, unknown]> {
  const lines = headerLines(now);
  return headerLines(masked).filter((line) => line.includes(REDACTED)).map((line) => {
    const same = lines.filter((other) => headerName(other) === headerName(line));
    return [headerName(line), same.length === 0 ? undefined : same.map((other) => other.slice(other.indexOf(':') + 1).trim())];
  });
}

/** What each mask of an export stands for, by its place. Undefined: the credential is missing. */
function credentialsOf(stored: Connector, pending: PendingCredentials | null): ReadonlyMap<string, { readonly setting: string; readonly value: unknown }> {
  const found = new Map<string, { readonly setting: string; readonly value: unknown }>();
  const stack: Array<[masked: unknown, now: unknown, path: readonly string[]]> = [[maskedProperties(stored, pending), stored.properties, []]];
  while (stack.length > 0) {
    const [masked, now, path] = stack.pop()!;
    const put = (at: readonly string[], value: unknown): void => { found.set(JSON.stringify(at), { setting: at[0]!, value }); };
    if (path.length === 1 && path[0] === 'headers') {
      for (const [name, value] of hiddenHeaders(masked, now)) put([...path, name], value);
    } else if (typeof masked === 'string') {
      if (masked.includes(REDACTED)) put(path, typeof now === 'string' ? hiddenBy(masked, now) : now);
    } else if (isPlainObject(masked) || Array.isArray(masked)) {
      const inner = isPlainObject(now) || Array.isArray(now) ? Object.entries(now) : [];
      for (const [key, value] of Object.entries(masked)) stack.push([value, inner.find(([k]) => k === key)?.[1], [...path, key]]);
    }
  }
  return found;
}

/** The settings with a credential that is another one, or was missing, where an export has a mask before and after. */
export function changedCredentials(before: Connector, pending: PendingCredentials | null, after: Connector): readonly string[] {
  const had = credentialsOf(before, pending);
  const changed = [...credentialsOf(after, null)].filter(([at, { value }]) => had.has(at) && !isDeepStrictEqual(had.get(at)!.value, value));
  return [...new Set(changed.map(([, { setting }]) => setting))];
}

/** The settings of a connector with fewer credentials than before. */
export function lostCredentials(before: Properties, after: Properties): readonly string[] {
  const now = redactConnectorProperties(after);
  return Object.entries(redactConnectorProperties(before)).filter(([key, value]) => maskCount(value) > maskCount(now[key])).map(([key]) => key);
}
