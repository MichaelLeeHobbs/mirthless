import { XMLValidator } from 'fast-xml-parser';
import { parseFailureReason, parseForSandbox, type TypedText } from '@galvanigraph/engine';
import { builtDataType } from '@galvanigraph/core-models';
import { isPlainObject } from '@galvanigraph/core-util';
import type { ChannelDetail } from '../services/channel.service.js';
import { dataTypeOptionsFrom } from './data-type-options.js';
import { ServiceError } from './service-error.js';

/** By data type, for scripts: what the source hands on, which destinations and the postprocessor read. */
export function routedDataType(channel: Pick<ChannelDetail, 'inboundDataType' | 'transformers'>): string {
  return builtDataType(channel.transformers.find((t) => t.connectorId === null)) ?? channel.inboundDataType;
}

const XML_TYPES: ReadonlySet<string> = new Set(['XML', 'HL7V3']);

/** The parser reads what is not XML as something else, and that would be sent. */
function xmlProblem(content: string): string | null {
  const checked = XMLValidator.validate(content, { allowBooleanAttributes: true });
  if (checked !== true) return `${checked.err.msg} (line ${String(checked.err.line)})`;
  const parsed = parseForSandbox(content, 'XML');
  const roots = isPlainObject(parsed) ? Object.entries(parsed).filter(([name]) => !name.startsWith('?')) : [];
  const isOneRoot = roots.length === 1 && !Array.isArray(roots[0]?.[1]) && content.trimEnd().endsWith('>');
  return isOneRoot ? null : 'it has something beside its one root element';
}

export function readOutboundTemplate(content: string, dataType: string, properties: Readonly<Record<string, unknown>>): TypedText {
  const template = { content, dataType, options: dataTypeOptionsFrom(dataType, properties) };
  try {
    parseForSandbox(content, dataType, template.options);
  } catch (error: unknown) {
    throw new ServiceError('INVALID_INPUT', `it is not valid ${dataType}: ${parseFailureReason(error, dataType)}`);
  }
  const problem = XML_TYPES.has(dataType) ? xmlProblem(content) : null;
  if (problem !== null) throw new ServiceError('INVALID_INPUT', `it is not valid ${dataType}: ${problem}`);
  return template;
}

/**
 * By connector id, null for the source, without those of disabled destinations, which make nothing. Throws a ServiceError on one that cannot be read, so that
 * the channel refuses to deploy: each of its messages would fail.
 */
export function outboundTemplatesOf(channel: Pick<ChannelDetail, 'name' | 'transformers' | 'destinations'>): ReadonlyMap<string | null, TypedText> {
  const templates = new Map<string | null, TypedText>();
  const disabled = new Set<string | null>(channel.destinations.filter((d) => !d.enabled).map((d) => d.id));
  for (const transformer of channel.transformers) {
    const { connectorId, outboundTemplate, outboundProperties } = transformer;
    const dataType = builtDataType(transformer);
    if (dataType === null || outboundTemplate === null || disabled.has(connectorId)) continue;
    try {
      templates.set(connectorId, readOutboundTemplate(outboundTemplate, dataType, outboundProperties));
    } catch (error: unknown) {
      if (!(error instanceof ServiceError)) throw error;
      const whose = connectorId === null ? 'the source' : `destination "${channel.destinations.find((d) => d.id === connectorId)?.name ?? connectorId}"`;
      throw new ServiceError(error.code, `Channel ${channel.name}: the outbound template of ${whose} cannot be used: ${error.message}`);
    }
  }
  return templates;
}
