import { parseFailureReason, parseForSandbox, type TypedText } from '@galvanigraph/engine';
import type { ChannelDetail } from '../services/channel.service.js';
import { dataTypeOptionsFrom } from './data-type-options.js';
import { ServiceError } from './service-error.js';

type Transformer = Pick<ChannelDetail['transformers'][number], 'outboundTemplate' | 'outboundDataType'>;

/** The data type a transformer sends, or null when it has no outbound template and sends the message in the type it came in. A blank template is none, as in Mirth. */
export function builtDataType(transformer: Transformer | undefined): string | null {
  return (transformer?.outboundTemplate ?? '').trim() === '' ? null : transformer!.outboundDataType;
}

/** By data type, for scripts: what the source hands on, which destinations and the postprocessor read. */
export function routedDataType(channel: Pick<ChannelDetail, 'inboundDataType' | 'transformers'>): string {
  return builtDataType(channel.transformers.find((t) => t.connectorId === null)) ?? channel.inboundDataType;
}

export function readOutboundTemplate(content: string, dataType: string, properties: Readonly<Record<string, unknown>>): TypedText {
  const template = { content, dataType, options: dataTypeOptionsFrom(dataType, properties) };
  try {
    parseForSandbox(content, dataType, template.options);
  } catch (error: unknown) {
    throw new ServiceError('INVALID_INPUT', `it is not valid ${dataType}: ${parseFailureReason(error, dataType)}`);
  }
  return template;
}

/**
 * By connector id, null for the source. Throws a ServiceError on one that cannot be read, so that
 * the channel refuses to deploy: each of its messages would fail.
 */
export function outboundTemplatesOf(channel: Pick<ChannelDetail, 'name' | 'transformers' | 'destinations'>): ReadonlyMap<string | null, TypedText> {
  const templates = new Map<string | null, TypedText>();
  for (const transformer of channel.transformers) {
    const { connectorId, outboundTemplate, outboundProperties } = transformer;
    const dataType = builtDataType(transformer);
    if (dataType === null || outboundTemplate === null) continue;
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
