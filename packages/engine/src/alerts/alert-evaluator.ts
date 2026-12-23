import type { AlertTriggerInput, AlertTriggerType, ErrorEventType } from '@galvanigraph/core-models';

export type RaisedErrorType = Exclude<ErrorEventType, 'ANY'>;

export interface ChannelErrorEvent {
  readonly channelId: string;
  /** Each as exact as it is known: an alert for a connector is for the scripts that run for it too. */
  readonly errorTypes: readonly (RaisedErrorType | Exclude<AlertTriggerType, 'CHANNEL_ERROR' | 'CERTIFICATE_EXPIRY'>)[];
  readonly errorMessage: string;
  readonly timestamp: number;
}

export interface AlertAction {
  readonly id: string;
  readonly actionType: 'EMAIL' | 'CHANNEL' | 'WEBHOOK' | 'LOG';
  readonly recipients: readonly string[];
  readonly properties: Readonly<Record<string, unknown>> | null;
  /** What only the sender may read, encrypted. */
  readonly sealed?: string | null;
}

export interface LoadedAlert {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly trigger: AlertTriggerInput;
  readonly channelIds: readonly string[];
  readonly actions: readonly AlertAction[];
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string | null;
  readonly reAlertIntervalMs: number | null;
  readonly maxAlerts: number | null;
}

export function evaluateAlerts(
  event: ChannelErrorEvent,
  alerts: readonly LoadedAlert[],
): readonly LoadedAlert[] {
  const matched: LoadedAlert[] = [];

  for (const alert of alerts) {
    if (!alert.enabled) continue;
    if (!matchesTrigger(event, alert)) continue;
    matched.push(alert);
  }

  return matched;
}

/** No channel chosen means every channel. */
export function coversChannel(alert: LoadedAlert, channelId: string): boolean {
  return alert.channelIds.length === 0 || alert.channelIds.includes(channelId);
}

function matchesTrigger(event: ChannelErrorEvent, alert: LoadedAlert): boolean {
  if (alert.trigger.type !== 'CHANNEL_ERROR' || !coversChannel(alert, event.channelId)) return false;

  if (!matchesErrorType(event.errorTypes, alert.trigger.errorTypes)) {
    return false;
  }

  if (alert.trigger.regex) {
    if (!matchesRegex(event.errorMessage, alert.trigger.regex)) {
      return false;
    }
  }

  return true;
}

const CONNECTOR_OF: Readonly<Partial<Record<string, RaisedErrorType>>> = {
  PREPROCESSOR_SCRIPT: 'SOURCE_CONNECTOR',
  SOURCE_FILTER: 'SOURCE_CONNECTOR',
  SOURCE_TRANSFORMER: 'SOURCE_CONNECTOR',
  POSTPROCESSOR_SCRIPT: 'SOURCE_CONNECTOR',
  DESTINATION_FILTER: 'DESTINATION_CONNECTOR',
  DESTINATION_TRANSFORMER: 'DESTINATION_CONNECTOR',
} satisfies Partial<Record<RaisedErrorType, RaisedErrorType>>;

function matchesErrorType(
  raised: ChannelErrorEvent['errorTypes'],
  triggerTypes: readonly string[],
): boolean {
  if (triggerTypes.includes('ANY')) return true;
  return raised.some((type) => triggerTypes.includes(type) || triggerTypes.includes(CONNECTOR_OF[type] ?? type));
}

function matchesRegex(message: string, pattern: string): boolean {
  try {
    const regex = new RegExp(pattern);
    return regex.test(message);
  } catch {
    // Invalid regex pattern — treat as no match
    return false;
  }
}
