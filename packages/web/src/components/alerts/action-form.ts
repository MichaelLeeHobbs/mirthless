import { alertActionInputSchema, DEFAULT_WEBHOOK_BODY, webhookPropertiesSchema, type AlertActionInput, type AlertActionType, type WebhookMethod } from '@galvanigraph/core-models';
import { webhookBodyProblem } from '@galvanigraph/core-util';
import type { AlertActionDetail } from '../../api/client.js';

/** The page never gets a secret that is stored: it knows only that there is one. */
export interface SecretValue {
  readonly typed: string;
  readonly stored: boolean;
}

export interface WebhookHeaderValues {
  readonly name: string;
  readonly value: SecretValue;
}

export interface WebhookFormValues {
  readonly url: string;
  /** Of the URL that is stored. */
  readonly host: string | null;
  readonly method: WebhookMethod;
  readonly headers: readonly WebhookHeaderValues[];
  readonly key: SecretValue;
  readonly signingSecret: SecretValue;
  readonly includeErrorText: boolean;
  readonly whenCleared: boolean;
  readonly body: string;
}

/** The fields of every kind of action, so that a look at another kind loses none. */
export interface ActionFormValues {
  /** Of one that is stored. */
  readonly id?: string;
  readonly type: AlertActionType;
  readonly recipients: readonly string[];
  readonly channelId: string;
  readonly webhook: WebhookFormValues;
}

export const NO_SECRET: SecretValue = { typed: '', stored: false };

const NEW_WEBHOOK: WebhookFormValues = {
  url: '', host: null, method: 'POST', headers: [], key: NO_SECRET, signingSecret: NO_SECRET, includeErrorText: false, whenCleared: false, body: DEFAULT_WEBHOOK_BODY,
};

export const NEW_ACTION: ActionFormValues = { type: 'EMAIL', recipients: [], channelId: '', webhook: NEW_WEBHOOK };

function webhookFormValues(properties: Record<string, unknown> | null): WebhookFormValues {
  const { host, method, headerNames, hasKey, hasSigningSecret, includeErrorText, whenCleared, body } = webhookPropertiesSchema.parse(properties);
  return {
    url: '', host, method, headers: headerNames.map((name) => ({ name, value: { typed: '', stored: true } })),
    key: { typed: '', stored: hasKey }, signingSecret: { typed: '', stored: hasSigningSecret }, includeErrorText, whenCleared, body,
  };
}

export function actionFormValues({ id, actionType, recipients, properties }: AlertActionDetail): ActionFormValues {
  const common = { ...NEW_ACTION, id, recipients: [...recipients] };
  switch (actionType) {
    case 'WEBHOOK': return { ...common, type: 'WEBHOOK', webhook: webhookFormValues(properties) };
    case 'CHANNEL': return { ...common, type: 'CHANNEL', channelId: String(properties?.['channelId'] ?? '') };
    default: return { ...common, type: 'EMAIL' };
  }
}

/** Undefined keeps the stored one, null means none. */
function secretToSend({ typed, stored }: SecretValue): string | null | undefined {
  if (typed !== '') return typed;
  return stored ? undefined : null;
}

export function isSet({ typed, stored }: SecretValue): boolean {
  return typed !== '' || stored;
}

export function bodyProblem({ body, includeErrorText, key }: WebhookFormValues): string | null {
  return webhookBodyProblem(body, { includeErrorText, hasKey: isSet(key) });
}

/** One row that was added and left empty is not a header. */
const isFilled = ({ name, value }: WebhookHeaderValues): boolean => name !== '' || isSet(value);

function toInput({ type, recipients, channelId, webhook }: ActionFormValues, canEnd: boolean): AlertActionInput {
  if (type === 'EMAIL') return { type, recipients: [...recipients] };
  if (type === 'CHANNEL') return { type, recipients: [...recipients], channelId };
  const { url, method, headers, key, signingSecret, includeErrorText, whenCleared, body } = webhook;
  return {
    type,
    ...(url.trim() === '' ? {} : { url: url.trim() }),
    method,
    headers: headers.filter(isFilled).map(({ name, value }) => ({ name, ...(value.typed === '' ? {} : { value: value.typed }) })),
    key: secretToSend(key),
    signingSecret: secretToSend(signingSecret),
    includeErrorText,
    whenCleared: whenCleared && canEnd,
    body,
  };
}

function webhookProblem(webhook: WebhookFormValues, input: AlertActionInput): string | null {
  if (webhook.host === null && webhook.url.trim() === '') return 'Enter the URL of the webhook';
  const empty = webhook.headers.find((header) => isFilled(header) && !isSet(header.value));
  if (empty !== undefined) return `Enter the value of the header ${empty.name}`;
  return bodyProblem(webhook) ?? alertActionInputSchema.safeParse(input).error?.issues[0]?.message ?? null;
}

export type BuiltActions =
  | { readonly actions: AlertActionInput[]; readonly problem: null }
  | { readonly actions: null; readonly problem: string };

/** `canEnd`: what triggers the alert can be over. */
export function buildActions(values: readonly ActionFormValues[], canEnd: boolean): BuiltActions {
  const actions: AlertActionInput[] = [];
  for (const [index, action] of values.entries()) {
    const input = toInput(action, canEnd);
    const problem = action.type === 'WEBHOOK' ? webhookProblem(action.webhook, input) : null;
    if (problem !== null) return { actions: null, problem: `Action ${String(index + 1)}: ${problem}.` };
    actions.push(action.id === undefined ? input : { ...input, id: action.id });
  }
  return { actions, problem: null };
}
