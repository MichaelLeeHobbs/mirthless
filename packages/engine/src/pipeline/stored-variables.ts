import { isPlainObject } from '@galvanigraph/core-util';

/** The variables stored for a destination (`CONTENT_TYPE.CHANNEL_MAP`), or a source map. Undefined when none were. */
export function parseStoredVariables(stored: string | null): Readonly<Record<string, unknown>> | undefined | 'INVALID' {
  if (stored === null) return undefined;
  const value = parsed(stored);
  return isPlainObject(value) ? value : 'INVALID';
}

export const STORED_MAPS_INVALID = "the maps stored for it are not the message's maps";

export interface DestinationMaps {
  readonly channelMap: Readonly<Record<string, unknown>>;
  readonly connectorMap: Readonly<Record<string, unknown>>;
  readonly responseMap: Readonly<Record<string, unknown>>;
}

/** The maps stored for a destination's own script and its response transformer (`CONTENT_TYPE.DESTINATION_MAPS`). Undefined when none were. */
export function parseStoredMaps(stored: string | null): DestinationMaps | undefined | 'INVALID' {
  if (stored === null) return undefined;
  const value = parsed(stored);
  if (!isPlainObject(value)) return 'INVALID';
  const { channelMap, connectorMap, responseMap } = value;
  return isPlainObject(channelMap) && isPlainObject(connectorMap) && isPlainObject(responseMap)
    ? { channelMap, connectorMap, responseMap }
    : 'INVALID';
}

function parsed(stored: string): unknown {
  try {
    return JSON.parse(stored);
  } catch {
    return undefined;
  }
}
