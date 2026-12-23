import { z } from 'zod/v4';
import { regexError } from '../regex-error.js';
import { idSchema } from './id.schema.js';
import { withoutDefaults } from './without-defaults.js';

export const ALERT_TRIGGER_TYPES = ['CHANNEL_ERROR', 'NO_MESSAGES', 'QUEUE_DEPTH', 'ERROR_RATE', 'CERTIFICATE_EXPIRY'] as const;
export type AlertTriggerType = (typeof ALERT_TRIGGER_TYPES)[number];

export const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export const MAX_ALERT_WINDOW_MINUTES = 10_080;
/** An error rate is counted in memory. */
export const MAX_ERROR_RATE_MINUTES = 1_440;

export const ERROR_EVENT_TYPES = [
  'ANY',
  'SOURCE_CONNECTOR',
  'DESTINATION_CONNECTOR',
  'SOURCE_FILTER',
  'SOURCE_TRANSFORMER',
  'DESTINATION_FILTER',
  'DESTINATION_TRANSFORMER',
  'PREPROCESSOR_SCRIPT',
  'POSTPROCESSOR_SCRIPT',
  'DEPLOY_SCRIPT',
  'UNDEPLOY_SCRIPT',
] as const;
export type ErrorEventType = (typeof ERROR_EVENT_TYPES)[number];

export const ALERT_ACTION_TYPES = ['EMAIL', 'CHANNEL', 'WEBHOOK'] as const;

export type AlertActionType = (typeof ALERT_ACTION_TYPES)[number];

export const WEBHOOK_METHODS = ['POST', 'PUT'] as const;
export type WebhookMethod = (typeof WEBHOOK_METHODS)[number];

/** Refused at save, because a pattern that does not compile never matches and its alert never fires. */
const alertRegexSchema = z.string().superRefine((pattern, ctx) => {
  const message = regexError(pattern);
  if (message !== null) ctx.addIssue({ code: 'custom', message });
});

export const channelErrorTriggerSchema = z.object({
  type: z.literal('CHANNEL_ERROR'),
  errorTypes: z.array(z.enum(ERROR_EVENT_TYPES)).min(1),
  regex: alertRegexSchema.nullable().default(null),
});

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

const clockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'Use a time as HH:MM, from 00:00 to 23:59');

/** An end at or before the start is on the next day, and those hours belong to the day they start on. The same time twice is a whole day. */
export const activeHoursSchema = z.object({
  days: z.array(z.enum(WEEKDAYS)).min(1, 'Choose at least one day'),
  start: clockTimeSchema,
  end: clockTimeSchema,
  timeZone: z.string().refine(isTimeZone, 'Not a time zone, such as America/Chicago'),
});

export type ActiveHours = z.infer<typeof activeHoursSchema>;

const windowMinutesSchema = z.number().int().min(1).max(MAX_ALERT_WINDOW_MINUTES);

export const noMessagesTriggerSchema = z.object({
  type: z.literal('NO_MESSAGES'),
  windowMinutes: windowMinutesSchema,
  /** Silence counts only inside them. Null: always. */
  activeHours: activeHoursSchema.nullable().default(null),
});

export const queueDepthTriggerSchema = z.object({
  type: z.literal('QUEUE_DEPTH'),
  depth: z.object({ moreThan: z.number().int().min(0), forMinutes: windowMinutesSchema }).nullable(),
  /** The longest that a message may wait. */
  oldestMinutes: windowMinutesSchema.nullable(),
  /** A destination's `metaDataId`, of the one channel that the alert is for. Null: every queue of the channel. */
  destination: z.number().int().positive().nullable(),
}).refine((t) => t.depth !== null || t.oldestMinutes !== null, 'Set how many messages may be queued, how long one may wait, or both');

export const errorRateTriggerSchema = z.object({
  type: z.literal('ERROR_RATE'),
  windowMinutes: z.number().int().min(1).max(MAX_ERROR_RATE_MINUTES),
  moreThan: z.number().int().min(0).nullable(),
  percent: z.object({ moreThan: z.number().min(0).max(99), ofAtLeast: z.number().int().min(1) }).nullable(),
}).refine((t) => t.moreThan !== null || t.percent !== null, 'Set how many messages may fail, what percentage may, or both');

/** Days before a certificate expires at which its alert is sent. */
export const CERTIFICATE_NOTICE_DAYS = [30, 7, 0] as const;

export const certificateExpiryTriggerSchema = z.object({ type: z.literal('CERTIFICATE_EXPIRY') });

export const alertTriggerSchema = z.discriminatedUnion('type', [
  channelErrorTriggerSchema,
  noMessagesTriggerSchema,
  queueDepthTriggerSchema,
  errorRateTriggerSchema,
  certificateExpiryTriggerSchema,
]);

export type AlertTriggerInput = z.infer<typeof alertTriggerSchema>;

/** Of an action the alert has, in an update: it is changed in place. One without an id is new, and one that is left out goes. */
const savedActionId = { id: idSchema.optional() };

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** What Node writes in a header. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/** Of the Standard Webhooks scheme: 24 to 64 random bytes. */
function isSigningSecret(text: string): boolean {
  const digits = /^whsec_([A-Za-z0-9+/]+)={0,2}$/.exec(text)?.[1] ?? '';
  const bytes = Math.floor(digits.length * 3 / 4);
  return bytes >= 24 && bytes <= 64;
}

const webhookHeaderSchema = z.object({
  name: z.string().max(200).regex(HEADER_NAME, 'Not the name of a header'),
  /** Left out: the stored one is kept. */
  value: z.string().min(1).max(4_000).regex(HEADER_VALUE, 'A header cannot hold a line break or a character outside Latin-1').optional(),
});

/**
 * The URL, the values of the headers, the key and the signing secret are never read back. One that is left out of an
 * update keeps what is stored, but not for another server (D-528). Null: none.
 */
const webhookActionSchema = z.object({
  ...savedActionId,
  type: z.literal('WEBHOOK'),
  url: z.string().min(1).max(2_000).optional(),
  method: z.enum(WEBHOOK_METHODS),
  headers: z.array(webhookHeaderSchema).max(20)
    .refine((headers) => new Set(headers.map(({ name }) => name.toLowerCase())).size === headers.length, 'Each header can be set once'),
  key: z.string().min(1).max(1_000).nullable().optional(),
  signingSecret: z.string().refine(isSigningSecret, 'A signing secret is whsec_ and then 24 to 64 random bytes in base64').nullable().optional(),
  /** It can quote a message, and so hold PHI. */
  includeErrorText: z.boolean(),
  /** Also sends once the alert is over (D-529). A channel error has no end, and a certificate is replaced by who reads the alert, so nothing is sent for those. */
  whenCleared: z.boolean(),
  body: z.string().min(1).max(10_000),
});

export type WebhookActionInput = z.infer<typeof webhookActionSchema>;

/** Of a stored webhook, what may be read. */
export const webhookPropertiesSchema = z.object({
  method: z.enum(WEBHOOK_METHODS),
  host: z.string(),
  headerNames: z.array(z.string()),
  hasKey: z.boolean(),
  hasSigningSecret: z.boolean(),
  includeErrorText: z.boolean(),
  whenCleared: z.boolean().default(false),
  body: z.string(),
});

export type WebhookProperties = z.infer<typeof webhookPropertiesSchema>;

export const alertActionInputSchema = z.discriminatedUnion('type', [
  z.object({
    ...savedActionId,
    type: z.literal('EMAIL'),
    recipients: z.array(z.string().email()).min(1),
  }),
  z.object({
    ...savedActionId,
    type: z.literal('CHANNEL'),
    channelId: idSchema,
    recipients: z.array(z.string()).default([]),
  }),
  webhookActionSchema,
]);

export type AlertActionInput = z.infer<typeof alertActionInputSchema>;

export const createAlertSchema = z.object({
  name: z.string().min(1).max(255),
  description: z.string().default(''),
  enabled: z.boolean().default(true),
  trigger: alertTriggerSchema,
  channelIds: z.array(idSchema).default([]),
  actions: z.array(alertActionInputSchema).default([]),
  subjectTemplate: z.string().nullable().default(null),
  bodyTemplate: z.string().nullable().default(null),
  reAlertIntervalMs: z.number().int().nonnegative().nullable().default(null),
  maxAlerts: z.number().int().positive().nullable().default(null),
});

export type CreateAlertInput = z.infer<typeof createAlertSchema>;

export const updateAlertSchema = withoutDefaults(createAlertSchema).partial().extend({
  trigger: z.discriminatedUnion('type', [
    withoutDefaults(channelErrorTriggerSchema), withoutDefaults(noMessagesTriggerSchema), queueDepthTriggerSchema, errorRateTriggerSchema,
    certificateExpiryTriggerSchema,
  ]).optional(),
  revision: z.number().int().positive(),
});

export type UpdateAlertInput = z.infer<typeof updateAlertSchema>;

export const alertListQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(25),
});

export type AlertListQuery = z.infer<typeof alertListQuerySchema>;

export const patchAlertEnabledSchema = z.object({
  enabled: z.boolean(),
});

export type PatchAlertEnabledInput = z.infer<typeof patchAlertEnabledSchema>;

export const alertUuidParamSchema = z.object({
  id: idSchema,
});
