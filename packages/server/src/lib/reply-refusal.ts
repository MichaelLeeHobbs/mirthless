import { RESPONSE_MODE, httpSourcePropertiesSchema } from '@galvanigraph/core-models';
import { replyVariables } from '@galvanigraph/connectors';

interface AnsweringChannel {
  readonly responseMode: string;
  readonly sourceConnectorType: string;
  readonly sourceConnectorProperties: Readonly<Record<string, unknown>>;
}

/**
 * Why the channel cannot answer as its source is set up, or null. Deploy refuses such a channel: on
 * receipt, no script has run, so every caller would be told the default status, without the headers.
 */
export function replyRefusal(channel: AnsweringChannel): string | null {
  if (channel.responseMode !== RESPONSE_MODE.AUTO_BEFORE || channel.sourceConnectorType !== 'HTTP') return null;
  const settings = httpSourcePropertiesSchema.safeParse(channel.sourceConnectorProperties);
  const names = settings.success ? replyVariables(settings.data) : [];
  if (names.length === 0) return null;
  return `it answers on receipt, before any script has run, but its answer needs ${names.join(', ')} (responseStatusCode, responseHeaders or responseHeadersVariable). `
    + 'Use another response mode, or a fixed status and headers';
}
