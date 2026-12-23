// What a Mirth transformer sends when it is not the message it got: an outbound template its steps fill (#801), or the message in another data type.

import { parseFailureReason, parseForSandbox } from '@galvanigraph/engine';
import { ServiceError } from '../lib/service-error.js';
import { readOutboundTemplate } from '../lib/outbound-template.js';
import { getBoolean, getNestedRecord, getString } from './mirth-xml.js';

/** GalvaniGraph's name for a Mirth data type: Mirth calls X12 "EDI/X12". */
export function mirthDataType(name: string | null): string | null {
  return name === 'EDI/X12' ? 'X12' : name;
}

export function dataTypes(transformer: Record<string, unknown>): readonly [string, string] {
  const type = (key: string): string => mirthDataType(getString(transformer, key)) ?? 'HL7V2';
  return [type('inboundDataType'), type('outboundDataType')];
}

/** Null for a blank one, which Mirth does not use. Its exports write the text in base64. */
export function templateText(transformer: Record<string, unknown>, key: 'inboundTemplate' | 'outboundTemplate'): string | null {
  const node = transformer[key];
  const written = getString(transformer, key) ?? getString(node, '#text') ?? '';
  const text = getString(node, '@_encoding') === 'base64' ? Buffer.from(written, 'base64').toString('utf8') : written;
  return text.trim() === '' ? null : text;
}

function transformerOf(connector: Record<string, unknown> | null): Record<string, unknown> {
  return getNestedRecord(connector ?? {}, 'transformer') ?? {};
}

export function hasOutboundTemplate(connector: Record<string, unknown> | null): boolean {
  return templateText(transformerOf(connector), 'outboundTemplate') !== null;
}

/** Of a template, whose text no data type here can be read as. */
const NOT_BUILT: ReadonlySet<string> = new Set(['DICOM', 'NCPDP']);

function whyNoTemplate(transformer: Record<string, unknown>, template: string, properties: Readonly<Record<string, unknown>>): string | null {
  const [, dataType] = dataTypes(transformer);
  if (NOT_BUILT.has(dataType)) return `of type ${dataType}, which GalvaniGraph cannot build`;
  const reading = getNestedRecord(getNestedRecord(transformer, 'outboundProperties') ?? {}, 'serializationProperties') ?? {};
  if (dataType === 'XML' && template.includes('xmlns') && getBoolean(reading, 'stripNamespaces', false)) {
    return 'whose namespace definitions Mirth takes out, and GalvaniGraph would keep them';
  }
  try {
    readOutboundTemplate(template, dataType, properties);
    return null;
  } catch (error: unknown) {
    if (!(error instanceof ServiceError)) throw error;
    return `that GalvaniGraph cannot use: ${error.message}`;
  }
}

/** `whose` is as in `its source transformer`; `properties` are those of the outbound type as they are imported. */
export function templateHold(transformer: Record<string, unknown>, whose: string, properties: Readonly<Record<string, unknown>>): string | null {
  const template = templateText(transformer, 'outboundTemplate');
  const why = template === null ? null : whyNoTemplate(transformer, template, properties);
  return why === null ? null : `${whose} makes its message from an outbound template ${why}`;
}

/** The data type Mirth makes of a message by itself, for a transformer without a template to fill. */
function convertsTo(connector: Record<string, unknown> | null): string | null {
  const [inbound, outbound] = dataTypes(transformerOf(connector));
  return inbound === outbound || hasOutboundTemplate(connector) ? null : outbound;
}

/** Whether a setting of the connector, at any depth, sends the message as its transformer left it. */
function sendsMessage(properties: unknown): boolean {
  return JSON.stringify(properties ?? {}).includes('message.encodedData');
}

/**
 * GalvaniGraph sends a message in the type it has until a script or a template makes another of it.
 * A destination that sends only values its scripts made is not held.
 */
export function conversionHold(source: Record<string, unknown> | null, destination: Record<string, unknown>): string | null {
  if (hasOutboundTemplate(destination) || !sendsMessage(destination['properties'])) return null;
  const converted = convertsTo(destination) ?? (hasOutboundTemplate(source) ? null : convertsTo(source));
  if (converted === null) return null;
  return `"${getString(destination, 'name') ?? ''}" sends a message that Mirth converts to ${converted} by itself, and GalvaniGraph would send it unconverted`;
}

/** What `tmp` is set to in the script of a response transformer, which has no template of its own, or why it cannot be. */
export function responseTemplate(transformer: Record<string, unknown>, template: string, dataType: string): { readonly expression: string } | { readonly why: string } {
  const [, outbound] = dataTypes(transformer);
  const text = JSON.stringify(template);
  const expressions: Readonly<Record<string, string>> = { HL7V2: `parseHL7(${text})`, JSON: `JSON.parse(${text})`, RAW: text };
  const expression = Object.hasOwn(expressions, outbound) ? expressions[outbound] : undefined;
  // What the script returns is written in the channel's type, and an object that is XML or rows is not written as JSON.
  if (expression === undefined || (outbound === 'JSON' && (dataType === 'XML' || dataType === 'DELIMITED'))) {
    return { why: `of type ${outbound}, which a response transformer cannot build in a channel of type ${dataType}` };
  }
  try {
    parseForSandbox(template, outbound);
    return { expression };
  } catch (error: unknown) {
    return { why: `that GalvaniGraph cannot use: it is not valid ${outbound}: ${parseFailureReason(error, outbound)}` };
  }
}

