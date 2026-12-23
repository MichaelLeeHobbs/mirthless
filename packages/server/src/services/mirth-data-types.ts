// The data type settings of a Mirth transformer that GalvaniGraph has nothing for (D-421). Mirth applies
// the namespace, separator and strict parser settings with no transformer step as well.

import { scriptElements } from './mirth-elements.js';
import { filterOf, transforms } from './mirth-steps.js';
import { getBoolean, getNestedRecord, getString } from './mirth-xml.js';

/** The settings of one side, when its data type is `type`. */
function settingsOf(connector: Record<string, unknown>, side: 'inbound' | 'outbound', group: string, type: string): Record<string, unknown> | null {
  const transformer = getNestedRecord(connector, 'transformer') ?? {};
  if (getString(transformer, `${side}DataType`) !== type) return null;
  return getNestedRecord(getNestedRecord(transformer, `${side}Properties`) ?? {}, group) ?? {};
}

/** `transformer` says whose, as in `its source transformer`. */
export function dataTypeChanges(connector: Record<string, unknown>, transformer: string): readonly string[] {
  const changes: string[] = [];
  if (getBoolean(settingsOf(connector, 'inbound', 'serializationProperties', 'XML') ?? {}, 'stripNamespaces', false)) {
    changes.push(`${transformer} takes the namespace definitions out of the XML in Mirth, and GalvaniGraph would keep them`);
  }
  const separator = getString(settingsOf(connector, 'outbound', 'deserializationProperties', 'HL7V2') ?? {}, 'segmentDelimiter') ?? '';
  if (separator !== '' && separator !== '\\r') changes.push(`${transformer} ends its HL7 segments with ${separator} in Mirth, and GalvaniGraph would end them with \\r`);
  return changes;
}

function runsScripts(connector: Record<string, unknown>): boolean {
  return transforms(connector) || scriptElements(filterOf(connector) ?? {}, 'rules', 'rule').length > 0;
}

/** Mirth reads the validation only with its strict parser, and what scripts see apart only without it. */
function hl7Reading(connector: Record<string, unknown>): readonly string[] {
  const strict = (settings: Record<string, unknown> | null, of: string): string[] => {
    if (!getBoolean(settings ?? {}, 'useStrictParser', false)) return [];
    return [`useStrictParser true${of}`, ...(getBoolean(settings ?? {}, 'useStrictValidation', false) ? [`useStrictValidation true${of}`] : [])];
  };
  const inbound = settingsOf(connector, 'inbound', 'serializationProperties', 'HL7V2');
  const read = strict(inbound, '');
  const seen = read.length > 0 || !runsScripts(connector) ? []
    : ['handleRepetitions', 'handleSubcomponents'].filter((key) => !getBoolean(inbound ?? {}, key, true)).map((key) => `${key} false`);
  return [...read, ...seen, ...strict(settingsOf(connector, 'outbound', 'deserializationProperties', 'HL7V2'), ' for the message it makes')];
}

export function dataTypeWarnings(connector: Record<string, unknown>, transformer: string, channelName: string): string[] {
  const prefix = `Channel "${channelName}": ${transformer}`;
  const changes = dataTypeChanges(connector, transformer).map((change) => `Channel "${channelName}": ${change}`);
  const changed = hl7Reading(connector);
  return changed.length === 0 ? changes
    : [...changes, `${prefix} reads HL7 in Mirth with settings GalvaniGraph does not have (${changed.join(', ')}): here scripts always see repetitions and subcomponents apart, and no message is refused for its structure`];
}
