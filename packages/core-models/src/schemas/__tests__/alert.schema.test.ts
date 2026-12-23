import { describe, it, expect } from 'vitest';
import {
  createAlertSchema,
  updateAlertSchema,
  alertActionInputSchema,
  alertListQuerySchema,
  alertUuidParamSchema,
  patchAlertEnabledSchema,
  alertTriggerSchema,
} from '../alert.schema.js';

const VALID_UUID = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';

const VALID_TRIGGER = {
  type: 'CHANNEL_ERROR' as const,
  errorTypes: ['ANY'] as const,
  regex: null,
};

const VALID_CREATE_INPUT = {
  name: 'Error Alert',
  description: 'Alerts on channel errors',
  enabled: true,
  trigger: VALID_TRIGGER,
  channelIds: [VALID_UUID],
  actions: [
    { type: 'EMAIL' as const, recipients: ['admin@hospital.org'] },
  ],
  subjectTemplate: 'Error in ${channelName}',
  bodyTemplate: 'Error details: ${error}',
  reAlertIntervalMs: 60000,
  maxAlerts: 10,
};

describe('alertTriggerSchema', () => {
  it('accepts valid CHANNEL_ERROR trigger', () => {
    const result = alertTriggerSchema.safeParse(VALID_TRIGGER);
    expect(result.success).toBe(true);
  });

  it('accepts multiple error types', () => {
    const result = alertTriggerSchema.safeParse({
      type: 'CHANNEL_ERROR',
      errorTypes: ['SOURCE_CONNECTOR', 'DESTINATION_CONNECTOR', 'SOURCE_FILTER'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects empty errorTypes array', () => {
    const result = alertTriggerSchema.safeParse({
      type: 'CHANNEL_ERROR',
      errorTypes: [],
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid trigger type', () => {
    const result = alertTriggerSchema.safeParse({
      type: 'INVALID_TYPE',
      errorTypes: ['ANY'],
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid error event type', () => {
    const result = alertTriggerSchema.safeParse({
      type: 'CHANNEL_ERROR',
      errorTypes: ['NONEXISTENT_EVENT'],
    });
    expect(result.success).toBe(false);
  });

  it('defaults regex to null', () => {
    const result = alertTriggerSchema.safeParse({
      type: 'CHANNEL_ERROR',
      errorTypes: ['ANY'],
    });
    expect(result.success).toBe(true);
    if (!result.success || result.data.type !== 'CHANNEL_ERROR') return;
    expect(result.data.regex).toBeNull();
  });

  it('accepts regex string', () => {
    const result = alertTriggerSchema.safeParse({
      type: 'CHANNEL_ERROR',
      errorTypes: ['ANY'],
      regex: 'timeout|connection refused',
    });
    expect(result.success).toBe(true);
    if (!result.success || result.data.type !== 'CHANNEL_ERROR') return;
    expect(result.data.regex).toBe('timeout|connection refused');
  });

  it('rejects a regex that does not compile, saying why', () => {
    const result = alertTriggerSchema.safeParse({ type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: '[unclosed' });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([['regex']]);
    expect(result.error?.issues[0]?.message).toContain('Unterminated character class');
  });

  it('rejects a bad regex in an update', () => {
    const result = updateAlertSchema.safeParse({ revision: 1, trigger: { ...VALID_TRIGGER, regex: '(' } });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([['trigger', 'regex']]);
  });

  it('SEC-CRT-02: accepts a CERTIFICATE_EXPIRY trigger, new and in an update', () => {
    const trigger = { type: 'CERTIFICATE_EXPIRY' };
    expect(alertTriggerSchema.parse(trigger)).toEqual(trigger);
    expect(updateAlertSchema.parse({ trigger, revision: 1 })).toEqual({ trigger, revision: 1 });
  });

  it('accepts a NO_MESSAGES trigger with a window in minutes', () => {
    const result = alertTriggerSchema.safeParse({ type: 'NO_MESSAGES', windowMinutes: 30 });
    expect(result.success).toBe(true);
  });

  it('takes a silence without active hours as one that always counts', () => {
    expect(alertTriggerSchema.parse({ type: 'NO_MESSAGES', windowMinutes: 30 })).toEqual({ type: 'NO_MESSAGES', windowMinutes: 30, activeHours: null });
  });

  const HOURS = { days: ['MON', 'SUN'], start: '22:00', end: '06:00', timeZone: 'America/Chicago' };

  it('accepts active hours, also ones that run into the next day', () => {
    expect(alertTriggerSchema.safeParse({ type: 'NO_MESSAGES', windowMinutes: 30, activeHours: HOURS }).success).toBe(true);
  });

  it.each([
    ['no day', { days: [] }], ['a day that is none', { days: ['MONDAY'] }], ['an hour 24', { end: '24:00' }],
    ['a time without its zero', { start: '7:00' }], ['an unknown time zone', { timeZone: 'Mars/Olympus' }],
  ])('rejects active hours with %s', (_what, wrong) => {
    expect(alertTriggerSchema.safeParse({ type: 'NO_MESSAGES', windowMinutes: 30, activeHours: { ...HOURS, ...wrong } }).success).toBe(false);
  });

  const QUEUE = { type: 'QUEUE_DEPTH', depth: { moreThan: 0, forMinutes: 10 }, oldestMinutes: null, destination: null };
  const RATE = { type: 'ERROR_RATE', windowMinutes: 15, moreThan: 5, percent: null };

  it.each([
    QUEUE, { ...QUEUE, depth: null, oldestMinutes: 30 }, { ...QUEUE, oldestMinutes: 30, destination: 2 },
    RATE, { ...RATE, moreThan: null, percent: { moreThan: 10, ofAtLeast: 20 } },
  ])('accepts %j', (trigger) => {
    expect(alertTriggerSchema.parse(trigger)).toEqual(trigger);
  });

  it.each([
    ['a queue alert that asks for nothing', { ...QUEUE, depth: null }],
    ['the source as a destination', { ...QUEUE, destination: 0 }],
    ['a depth for no time', { ...QUEUE, depth: { moreThan: 5, forMinutes: 0 } }],
    ['a rate alert that asks for nothing', { ...RATE, moreThan: null }],
    ['more than all', { ...RATE, percent: { moreThan: 100, ofAtLeast: 1 } }],
    ['a rate over more than a day', { ...RATE, windowMinutes: 1_441 }],
  ])('rejects %s, and an update with it', (_what, trigger) => {
    expect(alertTriggerSchema.safeParse(trigger).success).toBe(false);
    expect(updateAlertSchema.safeParse({ revision: 1, trigger }).success).toBe(false);
  });

  it('rejects a NO_MESSAGES trigger without a valid window', () => {
    expect(alertTriggerSchema.safeParse({ type: 'NO_MESSAGES' }).success).toBe(false);
    expect(alertTriggerSchema.safeParse({ type: 'NO_MESSAGES', windowMinutes: 0 }).success).toBe(false);
    expect(alertTriggerSchema.safeParse({ type: 'NO_MESSAGES', windowMinutes: 1.5 }).success).toBe(false);
    expect(alertTriggerSchema.safeParse({ type: 'NO_MESSAGES', windowMinutes: 10_081 }).success).toBe(false);
  });
});

describe('alertActionInputSchema', () => {
  it('accepts valid EMAIL action', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'EMAIL',
      recipients: ['admin@hospital.org'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts EMAIL with multiple recipients', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'EMAIL',
      recipients: ['admin@hospital.org', 'ops@hospital.org'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects EMAIL with invalid email', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'EMAIL',
      recipients: ['not-an-email'],
    });
    expect(result.success).toBe(false);
  });

  it('rejects EMAIL with empty recipients', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'EMAIL',
      recipients: [],
    });
    expect(result.success).toBe(false);
  });

  it('accepts valid CHANNEL action', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'CHANNEL',
      channelId: VALID_UUID,
    });
    expect(result.success).toBe(true);
  });

  it('rejects CHANNEL with invalid UUID', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'CHANNEL',
      channelId: 'not-a-uuid',
    });
    expect(result.success).toBe(false);
  });

  it('rejects unknown action type', () => {
    const result = alertActionInputSchema.safeParse({
      type: 'SMS',
      recipients: ['1234567890'],
    });
    expect(result.success).toBe(false);
  });
});

describe('createAlertSchema', () => {
  it('accepts valid full input', () => {
    const result = createAlertSchema.safeParse(VALID_CREATE_INPUT);
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.name).toBe('Error Alert');
    expect(result.data.trigger.type).toBe('CHANNEL_ERROR');
    expect(result.data.actions).toHaveLength(1);
  });

  it('applies defaults for optional fields', () => {
    const result = createAlertSchema.safeParse({
      name: 'Minimal Alert',
      trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'] },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.description).toBe('');
    expect(result.data.enabled).toBe(true);
    expect(result.data.channelIds).toEqual([]);
    expect(result.data.actions).toEqual([]);
    expect(result.data.subjectTemplate).toBeNull();
    expect(result.data.bodyTemplate).toBeNull();
    expect(result.data.reAlertIntervalMs).toBeNull();
    expect(result.data.maxAlerts).toBeNull();
  });

  it('rejects empty name', () => {
    const result = createAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      name: '',
    });
    expect(result.success).toBe(false);
  });

  it('rejects name exceeding 255 characters', () => {
    const result = createAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      name: 'x'.repeat(256),
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid channelId UUID', () => {
    const result = createAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      channelIds: ['not-a-uuid'],
    });
    expect(result.success).toBe(false);
  });

  it('rejects negative reAlertIntervalMs', () => {
    const result = createAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      reAlertIntervalMs: -1,
    });
    expect(result.success).toBe(false);
  });

  it('rejects zero maxAlerts', () => {
    const result = createAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      maxAlerts: 0,
    });
    expect(result.success).toBe(false);
  });

  it('rejects non-integer maxAlerts', () => {
    const result = createAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      maxAlerts: 1.5,
    });
    expect(result.success).toBe(false);
  });
});

describe('updateAlertSchema', () => {
  // #400: what it fills in, the server writes over what is stored, the actions included.
  it.each([{}, { name: 'Updated Name' }])('fills nothing in: %j', (body) => {
    expect(updateAlertSchema.parse({ revision: 1, ...body })).toEqual({ revision: 1, ...body });
  });

  it('refuses a silence trigger without its active hours, which it would turn off unseen', () => {
    const trigger = { type: 'NO_MESSAGES', windowMinutes: 5 };
    expect(updateAlertSchema.safeParse({ revision: 1, trigger }).error?.issues.map((i) => i.path)).toEqual([['trigger', 'activeHours']]);
    expect(updateAlertSchema.parse({ revision: 1, trigger: { ...trigger, activeHours: null } }).trigger).toEqual({ ...trigger, activeHours: null });
  });

  it('refuses an error trigger without its regex, and takes one without a regex as null', () => {
    const trigger = { type: 'CHANNEL_ERROR', errorTypes: ['ANY'] };
    expect(updateAlertSchema.safeParse({ revision: 1, trigger }).error?.issues.map((i) => i.path)).toEqual([['trigger', 'regex']]);
    expect(updateAlertSchema.parse({ revision: 1, trigger: { ...trigger, regex: null } }).trigger).toEqual({ ...trigger, regex: null });
  });

  it('requires revision', () => {
    const result = updateAlertSchema.safeParse({
      name: 'Updated Name',
    });
    expect(result.success).toBe(false);
  });

  it('rejects non-positive revision', () => {
    const result = updateAlertSchema.safeParse({
      name: 'test',
      revision: 0,
    });
    expect(result.success).toBe(false);
  });

  it('rejects negative revision', () => {
    const result = updateAlertSchema.safeParse({
      name: 'test',
      revision: -1,
    });
    expect(result.success).toBe(false);
  });

  it('accepts full update payload', () => {
    const result = updateAlertSchema.safeParse({
      ...VALID_CREATE_INPUT,
      revision: 2,
    });
    expect(result.success).toBe(true);
  });
});

describe('alertListQuerySchema', () => {
  it('applies defaults', () => {
    const result = alertListQuerySchema.safeParse({});
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.page).toBe(1);
    expect(result.data.pageSize).toBe(25);
  });

  it('coerces string values', () => {
    const result = alertListQuerySchema.safeParse({ page: '3', pageSize: '50' });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.page).toBe(3);
    expect(result.data.pageSize).toBe(50);
  });

  it('rejects pageSize over 100', () => {
    const result = alertListQuerySchema.safeParse({ pageSize: 101 });
    expect(result.success).toBe(false);
  });

  it('rejects non-positive page', () => {
    const result = alertListQuerySchema.safeParse({ page: 0 });
    expect(result.success).toBe(false);
  });
});

describe('alertUuidParamSchema', () => {
  it('accepts valid UUID', () => {
    const result = alertUuidParamSchema.safeParse({ id: VALID_UUID });
    expect(result.success).toBe(true);
  });

  it('rejects invalid UUID', () => {
    const result = alertUuidParamSchema.safeParse({ id: 'not-a-uuid' });
    expect(result.success).toBe(false);
  });

  it('rejects missing id', () => {
    const result = alertUuidParamSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

describe('a webhook action', () => {
  const WEBHOOK = { type: 'WEBHOOK', url: 'https://hooks.example.org/T0', method: 'POST', headers: [], includeErrorText: false, whenCleared: false, body: '{}' };
  const secret = (bytes: number): string => `whsec_${Buffer.alloc(bytes, 7).toString('base64')}`;
  const problem = (changes: Record<string, unknown>): string | undefined => alertActionInputSchema.safeParse({ ...WEBHOOK, ...changes }).error?.issues[0]?.message;

  it.each([
    ['without what an update keeps', { url: undefined, headers: [{ name: 'Authorization' }] }],
    ['with a key and a signing secret', { key: 'R0UT1NG', signingSecret: secret(32) }],
    ['with neither, to remove them', { key: null, signingSecret: null }],
    ['with a header value outside ASCII', { headers: [{ name: 'X-Site', value: 'Zürich' }] }],
  ])('is accepted %s', (_what, changes) => {
    expect(alertActionInputSchema.parse({ ...WEBHOOK, ...changes })).toEqual({ ...WEBHOOK, ...changes });
  });

  it.each([
    ['a method that sends no body', { method: 'GET' }],
    ['an empty body', { body: '' }],
    ['an empty header value', { headers: [{ name: 'X-Api-Key', value: '' }] }],
    ['more than 20 headers', { headers: Array.from({ length: 21 }, (_, i) => ({ name: `X-${String(i)}`, value: 'v' })) }],
  ])('is refused with %s', (_what, changes) => {
    expect(problem(changes)).toBeDefined();
  });

  it.each(['X Api', 'X:Api', 'X-Äpi', ''])('is refused with the header name %j', (name) => {
    expect(problem({ headers: [{ name, value: 'v' }] })).toBe('Not the name of a header');
  });

  it.each(['a\r\nX-Other: b', 'a\nb', String.fromCharCode(0x2019)])('is refused with the header value %j', (value) => {
    expect(problem({ headers: [{ name: 'X-Api', value }] })).toMatch(/^A header cannot hold/);
  });

  it('is refused with one header twice, whatever its case', () => {
    expect(problem({ headers: [{ name: 'X-Api', value: 'a' }, { name: 'x-api', value: 'b' }] })).toBe('Each header can be set once');
  });

  it.each([24, 25, 26, 64])('takes a signing secret of %i bytes', (bytes) => {
    expect(problem({ signingSecret: secret(bytes) })).toBeUndefined();
  });

  it.each([['of 23 bytes', secret(23)], ['of 65 bytes', secret(65)], ['without its prefix', secret(32).slice(6)], ['that is not base64', `whsec_${'!'.repeat(40)}`]])('refuses a signing secret %s', (_what, signingSecret) => {
    expect(problem({ signingSecret })).toMatch(/^A signing secret is whsec_/);
  });
});

describe('patchAlertEnabledSchema', () => {
  it('accepts boolean enabled', () => {
    expect(patchAlertEnabledSchema.safeParse({ enabled: true }).success).toBe(true);
    expect(patchAlertEnabledSchema.safeParse({ enabled: false }).success).toBe(true);
  });

  it('rejects missing enabled', () => {
    const result = patchAlertEnabledSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('rejects non-boolean enabled', () => {
    const result = patchAlertEnabledSchema.safeParse({ enabled: 'yes' });
    expect(result.success).toBe(false);
  });
});
