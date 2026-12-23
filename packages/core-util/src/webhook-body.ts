import { WEBHOOK_BODY_VARIABLES, type WebhookBodyVariable } from '@galvanigraph/core-models';
import { fillPlaceholders, placeholderNames, recordLookup } from './placeholders.js';

export type WebhookBodyValues = Readonly<Record<WebhookBodyVariable, string>>;

const KNOWN: ReadonlySet<string> = new Set(WEBHOOK_BODY_VARIABLES.map(({ name }) => name));
/** Begins with no letter or digit that JSON takes after a backslash: `\${name}` would change the first character of the value. */
const SAMPLE = Object.fromEntries(WEBHOOK_BODY_VARIABLES.map(({ name }) => [name, 'x'])) as unknown as WebhookBodyValues;

/** Each value is escaped for the JSON text it stands in, so that none can add a field or end the text. */
export function fillWebhookBody(template: string, values: WebhookBodyValues): string {
  const escaped = Object.entries(values).map(([name, value]) => [name, JSON.stringify(value).slice(1, -1)]);
  return fillPlaceholders(template, recordLookup(Object.fromEntries(escaped) as Record<string, string>));
}

export interface WebhookBodyOptions {
  readonly includeErrorText: boolean;
  readonly hasKey: boolean;
}

/** Why a webhook cannot send this template, or null. */
export function webhookBodyProblem(template: string, { includeErrorText, hasKey }: WebhookBodyOptions): string | null {
  const names = placeholderNames(template);
  const unknown = names.find((name) => !KNOWN.has(name));
  if (unknown !== undefined) return `The body uses \${${unknown}}, which a webhook does not have`;
  if (names.includes('errorMessage') && !includeErrorText) return 'The body uses ${errorMessage}: turn on "Include the error text", or use ${summary}, which holds no text of a message';
  if (names.includes('key') && !hasKey) return 'The body uses ${key}: enter the key';
  try {
    JSON.parse(fillWebhookBody(template, SAMPLE));
    return null;
  } catch {
    return 'The body is not JSON. Each ${...} must stand inside quotation marks, with no backslash before it';
  }
}
