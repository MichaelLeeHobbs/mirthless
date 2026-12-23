import type { AlertTemplateVariable } from '@galvanigraph/core-models';
import { errorInfo, fillPlaceholders, recordLookup } from '@galvanigraph/core-util';
import type { LoadedAlert, AlertAction, ChannelErrorEvent } from './alert-evaluator.js';

export interface AlertLogger {
  warn(obj: Record<string, unknown>, message: string): void;
}

export type ChannelSender = (
  channelId: string,
  content: string,
) => Promise<void>;

export type EmailSender = (
  to: readonly string[],
  subject: string,
  body: string,
) => Promise<void>;

export interface ActionDispatcherDeps {
  readonly logger: AlertLogger;
  readonly channelSender?: ChannelSender;
  readonly emailSender?: EmailSender;
  /** Name of the channel these alerts serve, for `${channelName}`. */
  readonly channelName?: string;
}

export async function dispatchActions(
  alert: LoadedAlert,
  event: ChannelErrorEvent,
  deps: ActionDispatcherDeps,
): Promise<void> {
  const content = formatAlertContent(alert, event, deps.channelName);

  for (const action of alert.actions) {
    await dispatchSingleAction(action, alert, event, content, deps);
  }
}

async function dispatchSingleAction(
  action: AlertAction,
  alert: LoadedAlert,
  event: ChannelErrorEvent,
  content: string,
  deps: ActionDispatcherDeps,
): Promise<void> {
  switch (action.actionType) {
    case 'EMAIL': {
      const recipients = action.recipients;
      if (recipients.length === 0) {
        deps.logger.warn(
          { alertId: alert.id, alertName: alert.name },
          `Alert "${alert.name}" EMAIL action has no recipients`,
        );
        break;
      }
      const subject = alert.subjectTemplate
        ? substituteAlertTemplate(alert.subjectTemplate, alert, event, deps.channelName)
        : `Alert: ${alert.name}`;
      if (deps.emailSender) {
        try {
          await deps.emailSender(recipients, subject, content);
        } catch {
          deps.logger.warn(
            { alertId: alert.id, alertName: alert.name, channelId: event.channelId },
            `Failed to send alert email for "${alert.name}"`,
          );
        }
      } else {
        deps.logger.warn(
          { alertId: alert.id, alertName: alert.name, channelId: event.channelId },
          `Alert "${alert.name}" triggered (no email sender configured): ${event.errorMessage}`,
        );
      }
      break;
    }

    case 'CHANNEL': {
      const targetChannelId = action.properties?.['channelId'];
      if (typeof targetChannelId === 'string' && deps.channelSender) {
        try {
          await deps.channelSender(targetChannelId, content);
        } catch (error: unknown) {
          deps.logger.warn(
            { ...errorInfo(error), alertId: alert.id, targetChannelId },
            `Failed to dispatch alert to channel ${targetChannelId}`,
          );
        }
      } else {
        deps.logger.warn(
          { alertId: alert.id, alertName: alert.name, channelId: event.channelId },
          `Alert "${alert.name}" triggered: ${event.errorMessage}`,
        );
      }
      break;
    }

    case 'LOG':
      deps.logger.warn(
        { alertId: alert.id, alertName: alert.name, channelId: event.channelId },
        `Alert "${alert.name}": ${event.errorMessage}`,
      );
      break;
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
