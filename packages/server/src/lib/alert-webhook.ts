// How the webhook action of an alert is stored and sent (D-528). What fails goes to the log, the event log and
// the Alerts page, so no error here names more than the host, the status or the name of a header.

import { createHmac } from 'node:crypto';
import { webhookPropertiesSchema, type WebhookActionInput, type WebhookProperties } from '@galvanigraph/core-models';
import { exchange, type HttpAnswer } from '@galvanigraph/connectors';
import { fillWebhookBody, webhookBodyProblem } from '@galvanigraph/core-util';
import { isReservedAddress, isReservedHostname, UndeliverableError, type AlertDelivery } from '@galvanigraph/engine';
import { z } from 'zod/v4';
import { config } from '../config/index.js';
import { decryptContent, encryptContent, isContentEncryptionConfigured } from './content-crypto.js';
import { guardedLookup } from './guarded-lookup.js';
import logger from './logger.js';
import { checkBeforeProxy } from './proxy-check.js';
import { ServiceError } from './service-error.js';

const MAX_ANSWER_BYTES = 64 * 1024;
/** From a receiver that is slow or busy, and may take it later. */
const PASSING_4XX: ReadonlySet<number> = new Set([408, 425, 429]);

const secretsSchema = z.object({
  url: z.string(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
  key: z.string().nullable(),
  signingSecret: z.string().nullable(),
});
type WebhookSecrets = z.infer<typeof secretsSchema>;

function invalid(message: string): ServiceError {
  return new ServiceError('INVALID_INPUT', message);
}

/** Private networks pass, as in Test Connection (D-262). */
function webhookUrl(text: string): URL {
  const url = URL.canParse(text) ? new URL(text) : null;
  if (url === null) throw invalid('The webhook URL cannot be read: it is one like https://host.example.org/path');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw invalid('The webhook URL must begin with https:// or http://');
  if (url.username !== '' || url.password !== '') throw invalid('The webhook URL cannot hold a user name or a password: send them in a header');
  if (isReservedHostname(url.hostname)) throw invalid(`A webhook cannot be sent to ${url.hostname}: it is a loopback or reserved address`);
  return url;
}

function seal(secrets: WebhookSecrets): string {
  if (!isContentEncryptionConfigured()) throw new ServiceError('CONFIG_ERROR', 'CONTENT_ENCRYPTION_KEY must be configured to store a webhook');
  const sealed = encryptContent(JSON.stringify(secrets));
  if (!sealed.ok) throw new ServiceError('CONFIG_ERROR', 'The webhook could not be encrypted', undefined, { cause: sealed.error });
  return sealed.value;
}

/** Null when there is none, or when it was encrypted with another key. */
function unseal(sealed: string | null | undefined): WebhookSecrets | null {
  const opened = typeof sealed === 'string' ? decryptContent(sealed) : null;
  return opened?.ok ? secretsSchema.parse(JSON.parse(opened.value)) : null;
}

type Keep = <T>(given: T | undefined, stored: T | null | undefined, what: string) => T | null;

/** What an update leaves out stays, but only for the server it was saved for: else it could be sent to one that shows it (D-409). */
function keeping(stored: WebhookSecrets | null, url: URL): Keep {
  const moved = stored !== null && new URL(stored.url).origin !== url.origin;
  return (given, kept, what) => {
    if (given !== undefined) return given;
    if (moved && kept !== null && kept !== undefined) throw invalid(`Enter ${what} again, or remove it: the webhook goes to another server now, and what is stored is kept only for the one it was saved for`);
    return kept ?? null;
  };
}

function headersOf(input: WebhookActionInput, stored: WebhookSecrets | null, keep: Keep): WebhookSecrets['headers'] {
  return input.headers.map(({ name, value }) => {
    const kept = stored?.headers.find((header) => header.name.toLowerCase() === name.toLowerCase())?.value;
    const what = `the value of the header ${name}`;
    const used = keep(value, kept, what);
    if (used === null) throw invalid(`Enter ${what}`);
    return { name, value: used };
  });
}

/** After a change of the encryption key, one that is left out would be gone, and the requests unsigned. */
function refuseLost(input: WebhookActionInput, before: StoredBefore | null | undefined): void {
  if (typeof before?.sealed !== 'string') return;
  const { hasKey, hasSigningSecret } = webhookPropertiesSchema.parse(before.properties);
  const lost = hasKey && input.key === undefined ? 'the key' : hasSigningSecret && input.signingSecret === undefined ? 'the signing secret' : null;
  if (lost !== null) throw invalid(`Enter ${lost} again, or remove it: the stored one cannot be decrypted with the CONTENT_ENCRYPTION_KEY of this server`);
}

interface StoredBefore {
  readonly properties: Record<string, unknown> | null;
  readonly sealed: string | null;
}

export interface StoredWebhook {
  readonly properties: WebhookProperties;
  readonly sealed: string;
}

/** `before`: the same action as it is stored, for an update. */
export function webhookToStore(input: WebhookActionInput, before: StoredBefore | null | undefined): StoredWebhook {
  const stored = unseal(before?.sealed);
  const text = input.url ?? stored?.url;
  if (text === undefined) throw invalid('Enter the URL of the webhook');
  const url = webhookUrl(text);
  const keep = keeping(stored, url);
  if (stored === null) refuseLost(input, before);
  const secrets: WebhookSecrets = {
    url: text,
    headers: headersOf(input, stored, keep),
    key: keep(input.key, stored?.key, 'the key'),
    signingSecret: keep(input.signingSecret, stored?.signingSecret, 'the signing secret'),
  };
  const { method, includeErrorText, whenCleared, body } = input;
  const problem = webhookBodyProblem(body, { includeErrorText, hasKey: secrets.key !== null });
  if (problem !== null) throw invalid(problem);
  // Encrypted again, the same text reads as another: the action would count as changed.
  const unchanged = typeof before?.sealed === 'string' && JSON.stringify(stored) === JSON.stringify(secrets);
  return {
    properties: {
      method, host: url.host, headerNames: secrets.headers.map(({ name }) => name),
      hasKey: secrets.key !== null, hasSigningSecret: secrets.signingSecret !== null, includeErrorText, whenCleared, body,
    },
    sealed: unchanged ? before.sealed : seal(secrets),
  };
}

const webhookLookup = guardedLookup((address) => isReservedAddress(address), (hostname) => new UndeliverableError(`${hostname} has a loopback or reserved address, which a webhook cannot be sent to`));

/** Standard Webhooks (https://www.standardwebhooks.com/). Each try has the same id, so a receiver can leave out a second copy. */
function signedHeaders(id: string, body: string, secret: string | null): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const identified = { 'webhook-id': id, 'webhook-timestamp': timestamp };
  if (secret === null) return identified;
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  return { ...identified, 'webhook-signature': `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}` };
}

function bodyOf({ alert, channelId, occasion, values, cleared }: AlertDelivery, { body, includeErrorText }: WebhookProperties, key: string | null): string {
  const filled = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value ?? ''])) as Record<keyof typeof values, string>;
  return fillWebhookBody(body, {
    ...filled,
    errorMessage: includeErrorText ? filled.errorMessage : '',
    link: new URL(channelId === null ? '/certificates' : `/channels/${channelId}/messages`, config.FRONTEND_URL).href,
    dedupKey: `${alert.id}:${channelId ?? occasion ?? ''}`,
    event: cleared ? 'resolve' : 'trigger',
    key: key ?? '',
  });
}

function refusal(status: number, host: string): Error {
  if (status >= 300 && status < 400) return new UndeliverableError(`HTTP ${String(status)}: ${host} redirects, which a webhook does not follow. Set the URL to the final address`);
  const message = `HTTP ${String(status)} from ${host}`;
  return status >= 400 && status < 500 && !PASSING_4XX.has(status) ? new UndeliverableError(message) : new Error(message);
}

export async function sendWebhook(delivery: AlertDelivery, signal: AbortSignal): Promise<void> {
  const secrets = unseal(delivery.action.sealed);
  if (secrets === null) throw new UndeliverableError('The webhook cannot be decrypted with the CONTENT_ENCRYPTION_KEY of this server: enter its URL and secrets again');
  const properties = webhookPropertiesSchema.parse(delivery.action.properties);
  const url = new URL(secrets.url);
  // An address that is written out is not looked up.
  if (isReservedHostname(url.hostname)) throw new UndeliverableError(`A webhook cannot be sent to ${url.hostname}: it is a loopback or reserved address`);
  const body = bodyOf(delivery, properties, secrets.key);
  const headers = {
    'Content-Type': 'application/json',
    ...Object.fromEntries(secrets.headers.map(({ name, value }) => [name, value])),
    ...signedHeaders(delivery.id, body, secrets.signingSecret),
  };
  const refusals: Error[] = [];
  const judge = ({ status }: HttpAnswer): { readonly status: 'SENT'; readonly content: string } => {
    if (status < 200 || status >= 300) refusals.push(refusal(status, url.host));
    return { status: 'SENT', content: '' };
  };
  await checkBeforeProxy(url, webhookLookup, signal);
  await exchange({ url, method: properties.method, headers, body, lookup: webhookLookup }, { message: {}, logger, signal, maxResponseBytes: MAX_ANSWER_BYTES }, judge);
  if (refusals[0] !== undefined) throw refusals[0];
}
