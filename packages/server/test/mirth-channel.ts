// A Mirth channel as its export writes it, for a test that changes a setting of one connector.
// The test file mocks lib/db.js and lib/event-emitter.js: vitest hoists a mock only there.

import { expect } from 'vitest';
import type { ChannelExportEntry } from '@galvanigraph/core-models';
import { MirthImportService, type MirthConvertResult } from '../src/services/mirth-import.service.js';

/** Null leaves the setting out. */
type Settings = Readonly<Record<string, string | null>>;

interface MirthConnector {
  readonly transport: string;
  /** Under `com.mirth.connect.connectors`. */
  readonly className: string;
  /** Its settings, as elements. */
  readonly properties: string;
  readonly transformer?: string;
  /** The elements of its filter. */
  readonly rules?: string;
  /** All that is in its filter, for one of an older Mirth. */
  readonly filter?: string;
  readonly responseTransformer?: string;
  readonly enabled?: boolean;
}

/** A text inside an element, whose line ends XML would otherwise change. */
export const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#xd;');

export const xml = (settings: Settings): string => Object.entries(settings).map(([key, value]) => (value === null ? '' : `<${key}>${value}</${key}>`)).join('');

/** One without steps. */
export function transformer(dataType: string, inboundProperties = '', outboundProperties = ''): string {
  return `<elements/><inboundDataType>${dataType}</inboundDataType><outboundDataType>${dataType}</outboundDataType>`
    + `<inboundProperties>${inboundProperties}</inboundProperties><outboundProperties>${outboundProperties}</outboundProperties>`;
}

export const STEP = '<elements><com.mirth.connect.plugins.javascriptstep.JavaScriptStep version="4.5.0"><name>s</name><sequenceNumber>0</sequenceNumber><enabled>true</enabled><script>var x = 1;</script></com.mirth.connect.plugins.javascriptstep.JavaScriptStep></elements>';

export const NO_QUEUE = '<destinationConnectorProperties version="4.5.0"><queueEnabled>false</queueEnabled><sendFirst>false</sendFirst><retryCount>0</retryCount></destinationConnectorProperties>';
export const QUEUE = NO_QUEUE.replace('<queueEnabled>false', '<queueEnabled>true');

export const CHANNEL_READER: MirthConnector = { transport: 'Channel Reader', className: 'vm.VmReceiverProperties', properties: '' };

function connector({ transport, className, properties, transformer: steps, rules = '', filter = `<elements>${rules}</elements>`, responseTransformer, enabled = true }: MirthConnector): string {
  return `<properties class="com.mirth.connect.connectors.${className}" version="4.5.0">${properties}</properties>`
    + `<transformer version="4.5.0">${steps ?? transformer('RAW')}</transformer><filter version="4.5.0">${filter}</filter>`
    + (responseTransformer === undefined ? '' : `<responseTransformer version="4.5.0">${responseTransformer}</responseTransformer>`)
    + `<transportName>${transport}</transportName><enabled>${String(enabled)}</enabled>`;
}

/** Its destination, if any, is "Out". `properties` are the channel's own. */
export function convertChannel(source: MirthConnector, destination?: MirthConnector, properties = ''): MirthConvertResult {
  const result = MirthImportService.convertXml('<channel version="4.5.0"><id>5c000455-0000-4000-8000-000000000001</id><name>C</name><revision>1</revision>'
    + `<sourceConnector version="4.5.0"><metaDataId>0</metaDataId><name>sourceConnector</name>${connector(source)}</sourceConnector>`
    + `<destinationConnectors>${destination === undefined ? '' : `<connector version="4.5.0"><metaDataId>1</metaDataId><name>Out</name>${connector(destination)}</connector>`}</destinationConnectors>`
    + `<properties version="4.5.0">${properties}</properties></channel>`);
  if (!result.ok) throw result.error;
  return result.value;
}

export const channelOf = (result: MirthConvertResult): ChannelExportEntry => result.channels[0]!;
export const sourceSettings = (result: MirthConvertResult): Readonly<Record<string, unknown>> => channelOf(result).sourceConnectorProperties;
export const destinationSettings = (result: MirthConvertResult): Readonly<Record<string, unknown>> => channelOf(result).destinations[0]!.properties;

/** Held for `text`, which the preview gives as a warning of its own too. */
export function expectHeld(result: MirthConvertResult, text: string): void {
  expect(channelOf(result).enabled).toBe(false);
  expect(Object.values(result.holds).flat().join(' ')).toContain(text);
  expect(result.warnings.filter((w) => w.includes(text))).toHaveLength(2);
}

export function expectWarned(result: MirthConvertResult, text: string): void {
  expect(result.holds).toEqual({});
  expect(result.warnings.filter((w) => w.includes(text))).toHaveLength(1);
}
