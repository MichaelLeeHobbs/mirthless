import { isDeepStrictEqual } from 'node:util';
import type { PendingCredentials } from '../db/schema/channels.js';
import { holdsRedacted, redactConnectorProperties, stripRedactedProperties } from './secret-redaction.js';

type Properties = Readonly<Record<string, unknown>>;

export interface Connector {
  readonly connectorType: string;
  readonly properties: Properties;
}

/** `stored`: the settings that an import made of `file`. Null: they have every credential that the file has a mask for. */
export function pendingCredentials(file: Connector, stored: Properties): PendingCredentials | null {
  const masked = redactConnectorProperties(stored);
  // Masked again: a file that somebody wrote can have one credential of a setting in clear.
  const left = Object.entries(redactConnectorProperties(file.properties)).filter(([key, value]) => holdsRedacted({ [key]: value }) && !isDeepStrictEqual(masked[key], value));
  return left.length === 0 ? null : { connectorType: file.connectorType, settings: Object.fromEntries(left) };
}

/**
 * The settings for an export, with a mask also for a credential that is still missing. Without it, the
 * file of a server that has never had the credential would take it away where there is one. A setting that
 * somebody has changed since the import is as they left it.
 */
export function maskedProperties(stored: Connector, pending: PendingCredentials | null): Record<string, unknown> {
  const settings = pending?.connectorType === stored.connectorType ? pending.settings : {};
  const waiting = Object.entries(settings).filter(([key, value]) =>
    isDeepStrictEqual(stripRedactedProperties({ [key]: value }, stored.properties)[key], stored.properties[key]));
  return { ...redactConnectorProperties(stored.properties), ...Object.fromEntries(waiting) };
}
