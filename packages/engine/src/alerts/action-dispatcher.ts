import { randomUUID } from 'node:crypto';
import type { AlertTemplateVariable } from '@galvanigraph/core-models';
import { fillPlaceholders, recordLookup } from '@galvanigraph/core-util';
import type { AlertDelivery } from './alert-deliveries.js';
import type { LoadedAlert, ChannelErrorEvent } from './alert-evaluator.js';

export interface AlertLogger {
  warn(obj: Record<string, unknown>, message: string): void;
}

export interface ActionDispatcherDeps {
  readonly logger: AlertLogger;
  /** Takes the delivery over: it returns before anything is sent. */
  readonly deliver: (delivery: AlertDelivery) => void;
  /** Name of the channel these alerts serve, for `${channelName}`. */
  readonly channelName?: string;
}

export function dispatchActions(alert: LoadedAlert, event: ChannelErrorEvent, deps: ActionDispatcherDeps): void {
  const subject = alert.subjectTemplate
    ? substituteAlertTemplate(alert.subjectTemplate, alert, event, deps.channelName)
    : `Alert: ${alert.name}`;
  const body = formatAlertContent(alert, event, deps.channelName);
  for (const action of alert.actions) {
    if (action.actionType === 'LOG') {
      deps.logger.warn({ alertId: alert.id, alertName: alert.name, channelId: event.channelId }, `Alert "${alert.name}": ${event.errorMessage}`);
      continue;
    }
    deps.deliver({ id: randomUUID(), alert: { id: alert.id, name: alert.name }, action, channelId: event.channelId, subject, body });
  }
}

function formatAlertContent(alert: LoadedAlert, event: ChannelErrorEvent, channelName?: string): string {
  const body = alert.bodyTemplate
    ? substituteAlertTemplate(alert.bodyTemplate, alert, event, channelName)
    : defaultAlertBody(alert, event);
  return body;
}

function defaultAlertBody(alert: LoadedAlert, event: ChannelErrorEvent): string {
  return [
    `Alert: ${alert.name}`,
    `Channel: ${event.channelId}`,
    `Error Type: ${event.errorTypes.join(', ')}`,
    `Error: ${event.errorMessage}`,
    `Time: ${alertTime(event.timestamp) ?? 'invalid timestamp'}`,
  ].join('\n');
}

/** A missing time (null from stored data) is not the 1970 epoch. */
function alertTime(timestamp: number): string | undefined {
  if (typeof timestamp !== 'number') return undefined;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function substituteAlertTemplate(
  template: string,
  alert: LoadedAlert,
  event: ChannelErrorEvent,
  channelName?: string,
): string {
  const values: Readonly<Record<AlertTemplateVariable, string | undefined>> = {
    alertName: alert.name,
    channelName: channelName ?? event.channelId,
    channelId: event.channelId,
    errorType: event.errorTypes.join(', '),
    errorMessage: event.errorMessage,
    timestamp: alertTime(event.timestamp),
  };
  return fillPlaceholders(template, recordLookup(values));
}
