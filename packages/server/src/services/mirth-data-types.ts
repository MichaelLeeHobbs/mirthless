// The data type settings of a Mirth transformer that GalvaniGraph has nothing for (D-421). They act only
// where Mirth turns the message into its own form and back, which it does when a transformer runs.

import { transforms } from './mirth-steps.js';
import { getBoolean, getNestedRecord, getString } from './mirth-xml.js';

/** How Mirth reads HL7 for a script, and its default. */
const HL7_READING: Readonly<Record<string, boolean>> = { handleRepetitions: true, handleSubcomponents: true, useStrictParser: false, useStrictValidation: false };

/** The settings of one side, when its data type is `type`. */
function settingsOf(connector: Record<string, unknown>, side: 'inbound' | 'outbound', group: string, type: string): Record<string, unknown> | null {
  const transformer = getNestedRecord(connector, 'transformer') ?? {};
  if (getString(transformer, `${side}DataType`) !== type) return null;
  return getNestedRecord(getNestedRecord(transformer, `${side}Properties`) ?? {}, group) ?? {};
}

/** `transformer` says whose, as in `its source transformer`. */
export function dataTypeChanges(connector: Record<string, unknown>, transformer: string): readonly string[] {
  if (!transforms(connector)) return [];
  const changes: string[] = [];
  if (getBoolean(settingsOf(connector, 'inbound', 'serializationProperties', 'XML') ?? {}, 'stripNamespaces', false)) {
    changes.push(`${transformer} takes the namespace definitions out of the XML in Mirth, and GalvaniGraph would keep them`);
  }
  const separator = getString(settingsOf(connector, 'outbound', 'deserializationProperties', 'HL7V2') ?? {}, 'segmentDelimiter') ?? '';
  if (separator !== '' && separator !== '\\r') changes.push(`${transformer} ends its HL7 segments with ${separator} in Mirth, and GalvaniGraph would end them with \\r`);
  return changes;
}

export function dataTypeWarnings(connector: Record<string, unknown>, transformer: string, channelName: string): string[] {
  const prefix = `Channel "${channelName}": ${transformer}`;
  const changes = dataTypeChanges(connector, transformer).map((change) => `Channel "${channelName}": ${change}`);
  const reading = transforms(connector) ? settingsOf(connector, 'inbound', 'serializationProperties', 'HL7V2') : null;
  const changed = Object.entries(reading === null ? {} : HL7_READING)
    .filter(([key, usual]) => getBoolean(reading ?? {}, key, usual) !== usual)
    .map(([key, usual]) => `${key} ${String(!usual)}`);
  return changed.length === 0 ? changes
    : [...changes, `${prefix} reads HL7 in Mirth with settings GalvaniGraph does not have (${changed.join(', ')}): here scripts always see repetitions and subcomponents apart, and no message is refused for its structure`];
}
