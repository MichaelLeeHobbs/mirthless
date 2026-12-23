import { alertTriggerSchema, ERROR_EVENT_TYPES, type ActiveHours, type AlertTriggerInput, type AlertTriggerType, type ErrorEventType } from '@galvanigraph/core-models';

/** The fields of every kind of trigger, so that a look at another kind loses none. Numbers are as typed. */
export interface TriggerFormValues {
  readonly type: AlertTriggerType;
  readonly errorTypes: readonly string[];
  readonly regex: string;
  readonly silentMinutes: string;
  readonly activeHours: ActiveHours | null;
  readonly queue: {
    readonly destination: number | null;
    readonly byDepth: boolean;
    readonly moreThan: string;
    readonly forMinutes: string;
    readonly byAge: boolean;
    readonly oldestMinutes: string;
  };
  readonly errorRate: {
    readonly windowMinutes: string;
    readonly byCount: boolean;
    readonly moreThan: string;
    readonly byPercent: boolean;
    readonly percent: string;
    readonly ofAtLeast: string;
  };
}

export const DEFAULT_TRIGGER: TriggerFormValues = {
  type: 'CHANNEL_ERROR',
  errorTypes: ['ANY'],
  regex: '',
  silentMinutes: '60',
  activeHours: null,
  queue: { destination: null, byDepth: true, moreThan: '100', forMinutes: '5', byAge: false, oldestMinutes: '30' },
  errorRate: { windowMinutes: '15', byCount: false, moreThan: '10', byPercent: true, percent: '10', ofAtLeast: '20' },
};

const FILL_IN = 'Correct the marked fields of the trigger.';

function isErrorEventType(value: string): value is ErrorEventType {
  return (ERROR_EVENT_TYPES as readonly string[]).includes(value);
}

const typedNumber = (text: string): number => (text.trim() === '' ? NaN : Number(text));

export function numberProblem(text: string, min: number, max: number | null, whole = true): string | null {
  const n = typedNumber(text);
  if (Number.isFinite(n) && n >= min && (max === null || n <= max) && (!whole || Number.isInteger(n))) return null;
  const range = max === null ? `${String(min)} or more` : `from ${String(min)} to ${max.toLocaleString('en-US')}`;
  return `Enter a ${whole ? 'whole ' : ''}number, ${range}.`;
}

function triggerOf(values: TriggerFormValues): AlertTriggerInput {
  const { queue, errorRate } = values;
  switch (values.type) {
    case 'CHANNEL_ERROR':
      return { type: values.type, errorTypes: values.errorTypes.filter(isErrorEventType), regex: values.regex || null };
    case 'NO_MESSAGES':
      return { type: values.type, windowMinutes: typedNumber(values.silentMinutes), activeHours: values.activeHours };
    case 'QUEUE_DEPTH':
      return {
        type: values.type,
        depth: queue.byDepth ? { moreThan: typedNumber(queue.moreThan), forMinutes: typedNumber(queue.forMinutes) } : null,
        oldestMinutes: queue.byAge ? typedNumber(queue.oldestMinutes) : null,
        destination: queue.destination,
      };
    case 'ERROR_RATE':
      return {
        type: values.type,
        windowMinutes: typedNumber(errorRate.windowMinutes),
        moreThan: errorRate.byCount ? typedNumber(errorRate.moreThan) : null,
        percent: errorRate.byPercent ? { moreThan: typedNumber(errorRate.percent), ofAtLeast: typedNumber(errorRate.ofAtLeast) } : null,
      };
    case 'CERTIFICATE_EXPIRY':
      return { type: values.type };
  }
}

export type BuiltTrigger = { readonly trigger: AlertTriggerInput; readonly problem: null } | { readonly trigger: null; readonly problem: string };

export function buildTrigger(values: TriggerFormValues): BuiltTrigger {
  const checked = alertTriggerSchema.safeParse(triggerOf(values));
  if (checked.success) return { trigger: checked.data, problem: null };
  const { path, code, message } = checked.error.issues[0]!;
  if (path[0] === 'errorTypes') return { trigger: null, problem: 'Choose at least one error event type.' };
  // One that is about no single field, so none is marked for it.
  const ofTheWhole = path.length === 0 && code === 'custom';
  return { trigger: null, problem: ofTheWhole ? `${message}.` : FILL_IN };
}

export function triggerFormValues(trigger: AlertTriggerInput): TriggerFormValues {
  const { queue, errorRate } = DEFAULT_TRIGGER;
  const values = { ...DEFAULT_TRIGGER, type: trigger.type };
  switch (trigger.type) {
    case 'CHANNEL_ERROR':
      return { ...values, errorTypes: trigger.errorTypes.length > 0 ? trigger.errorTypes : ['ANY'], regex: trigger.regex ?? '' };
    case 'NO_MESSAGES':
      return { ...values, silentMinutes: String(trigger.windowMinutes), activeHours: trigger.activeHours };
    case 'QUEUE_DEPTH':
      return {
        ...values,
        queue: {
          destination: trigger.destination,
          byDepth: trigger.depth !== null,
          moreThan: String(trigger.depth?.moreThan ?? queue.moreThan),
          forMinutes: String(trigger.depth?.forMinutes ?? queue.forMinutes),
          byAge: trigger.oldestMinutes !== null,
          oldestMinutes: String(trigger.oldestMinutes ?? queue.oldestMinutes),
        },
      };
    case 'ERROR_RATE':
      return {
        ...values,
        errorRate: {
          windowMinutes: String(trigger.windowMinutes),
          byCount: trigger.moreThan !== null,
          moreThan: String(trigger.moreThan ?? errorRate.moreThan),
          byPercent: trigger.percent !== null,
          percent: String(trigger.percent?.moreThan ?? errorRate.percent),
          ofAtLeast: String(trigger.percent?.ofAtLeast ?? errorRate.ofAtLeast),
        },
      };
    case 'CERTIFICATE_EXPIRY':
      return values;
  }
}
