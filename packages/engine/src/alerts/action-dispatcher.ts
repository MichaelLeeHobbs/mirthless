import { randomUUID } from 'node:crypto';
import { fillPlaceholders, recordLookup } from '@galvanigraph/core-util';
import type { AlertDelivery, AlertValues } from './alert-deliveries.js';
import type { AlertAction, LoadedAlert, ChannelErrorEvent } from './alert-evaluator.js';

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
  const values = alertValues(alert, event, deps.channelName);
  const subject = alert.subjectTemplate ? fill(alert.subjectTemplate, values) : `Alert: ${alert.name}`;
  const body = alert.bodyTemplate ? fill(alert.bodyTemplate, values) : defaultAlertBody(alert, event);
  for (const action of alert.actions) {
    if (action.actionType === 'LOG') {
      deps.logger.warn({ alertId: alert.id, alertName: alert.name, channelId: event.channelId }, `Alert "${alert.name}": ${event.errorMessage}`);
      continue;
    }
    deps.deliver({ id: randomUUID(), alert: { id: alert.id, name: alert.name }, action, channelId: event.channelId, subject, body, values, cleared: false });
  }
}

/** A certificate that expires soon, or has. */
export interface CertificateNotice {
  readonly certificateId: string;
  /** Another for each time that the certificate is told of: a paging tool calls nobody for an incident that is open. */
  readonly occasion: string;
  /** Fits where a paging tool or a chat shows one line. */
  readonly summary: string;
  readonly text: string;
  readonly usedBy: { readonly ids: string; readonly names: string };
  readonly timestamp: number;
}

/** One for all the channels that use the certificate. */
export function dispatchCertificateNotice(alert: LoadedAlert, notice: CertificateNotice, deps: Omit<ActionDispatcherDeps, 'channelName'>): void {
  const { certificateId, occasion, summary, text, usedBy, timestamp } = notice;
  const time = alertTime(timestamp);
  const values: AlertValues = {
    alertName: alert.name, channelName: usedBy.names, channelId: usedBy.ids, errorType: 'CERTIFICATE_EXPIRY', summary, errorMessage: text, timestamp: time,
  };
  const subject = alert.subjectTemplate ? fill(alert.subjectTemplate, values) : `Alert: ${alert.name}`;
  const body = alert.bodyTemplate ? fill(alert.bodyTemplate, values) : [`Alert: ${alert.name}`, text, `Time: ${time ?? 'invalid timestamp'}`].join('\n');
  for (const action of alert.actions) {
    if (action.actionType === 'LOG') {
      deps.logger.warn({ alertId: alert.id, alertName: alert.name, certificateId }, `Alert "${alert.name}": ${text}`);
      continue;
    }
    deps.deliver({ id: randomUUID(), alert: { id: alert.id, name: alert.name }, action, channelId: null, certificateId, occasion, subject, body, values, cleared: false });
  }
}

export function asksWhenCleared({ actionType, properties }: AlertAction): boolean {
  return actionType === 'WEBHOOK' && properties?.['whenCleared'] === true;
}

/** Only to a webhook that asks for it: a paging tool closes what the alert opened (D-529). */
export function dispatchCleared(alert: LoadedAlert, event: ChannelErrorEvent, deps: ActionDispatcherDeps): void {
  const values = alertValues(alert, event, deps.channelName);
  for (const action of alert.actions) {
    if (!asksWhenCleared(action)) continue;
    deps.deliver({
      id: randomUUID(), alert: { id: alert.id, name: alert.name }, action, channelId: event.channelId,
      subject: `Over: ${alert.name}`, body: event.errorMessage, values, cleared: true,
    });
  }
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

/** The text of an error can quote the message. That of a queue, a rate or a silence is ours. */
function summaryOf({ errorTypes, errorMessage }: ChannelErrorEvent): string {
  if (errorTypes.some((type) => type === 'QUEUE_DEPTH' || type === 'ERROR_RATE' || type === 'NO_MESSAGES')) return errorMessage;
  return `Error in the ${errorTypes.map((type) => type.toLowerCase().replaceAll('_', ' ')).join(' and the ')}`;
}

function alertValues(alert: LoadedAlert, event: ChannelErrorEvent, channelName: string | undefined): AlertValues {
  return {
    alertName: alert.name,
    channelName: channelName ?? event.channelId,
    channelId: event.channelId,
    errorType: event.errorTypes.join(', '),
    summary: summaryOf(event),
    errorMessage: event.errorMessage,
    timestamp: alertTime(event.timestamp),
  };
}

function fill(template: string, values: AlertValues): string {
  return fillPlaceholders(template, recordLookup(values));
}

export function substituteAlertTemplate(template: string, alert: LoadedAlert, event: ChannelErrorEvent, channelName?: string): string {
  return fill(template, alertValues(alert, event, channelName));
}
