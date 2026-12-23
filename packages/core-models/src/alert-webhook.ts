import { ALERT_TEMPLATE_VARIABLES } from './constants.js';

/** What the body of a webhook may use, written `${name}`. The server fills in exactly these and the editor lists exactly these. */
export const WEBHOOK_BODY_VARIABLES = [
  ...ALERT_TEMPLATE_VARIABLES,
  { name: 'link', description: 'Address in this server of the channel\'s messages, or of the certificates' },
  { name: 'dedupKey', description: 'The same for every alert of this kind about the same channel, or about the same date of a certificate, so that a paging tool can put them together' },
  { name: 'event', description: 'trigger, or resolve once it is over' },
  { name: 'key', description: 'The key entered below, for a service that wants it in the body' },
] as const;
export type WebhookBodyVariable = (typeof WEBHOOK_BODY_VARIABLES)[number]['name'];

export interface WebhookPreset {
  readonly name: string;
  readonly body: string;
  /** What else to enter. */
  readonly hint: string;
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);

export const DEFAULT_WEBHOOK_BODY = json({
  alert: '${alertName}',
  channel: '${channelName}',
  channelId: '${channelId}',
  event: '${event}',
  errorType: '${errorType}',
  summary: '${summary}',
  time: '${timestamp}',
  link: '${link}',
});

/** None holds `${errorMessage}`, which can quote a message (MON-DLV-09). */
export const WEBHOOK_PRESETS: readonly WebhookPreset[] = [
  { name: 'Plain JSON', hint: 'For a program of your own, or a service that maps the fields itself', body: DEFAULT_WEBHOOK_BODY },
  { name: 'Slack', hint: 'The URL is that of an incoming webhook of a Slack app', body: json({ text: '${alertName} on ${channelName}: ${summary}\n${link}' }) },
  {
    // The Workflows app takes a message with a card. The older incoming webhooks, which took a text, are switched off.
    name: 'Microsoft Teams',
    hint: 'The URL is that of a flow in the Workflows app, begun by a Teams webhook request',
    body: json({
      type: 'message',
      attachments: [{
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body: [
            { type: 'TextBlock', text: '${alertName}', weight: 'Bolder', size: 'Medium', wrap: true },
            { type: 'TextBlock', text: '${channelName}: ${summary}', wrap: true },
          ],
          actions: [{ type: 'Action.OpenUrl', title: 'Open GalvaniGraph', url: '${link}' }],
        },
      }],
    }),
  },
  {
    name: 'PagerDuty',
    hint: 'The URL is https://events.pagerduty.com/v2/enqueue, and the key is the integration key of the service',
    body: json({
      routing_key: '${key}',
      event_action: '${event}',
      dedup_key: '${dedupKey}',
      client: 'GalvaniGraph',
      client_url: '${link}',
      payload: { summary: '${alertName} on ${channelName}: ${summary}', source: '${channelName}', severity: 'error', timestamp: '${timestamp}', class: '${errorType}' },
    }),
  },
];
