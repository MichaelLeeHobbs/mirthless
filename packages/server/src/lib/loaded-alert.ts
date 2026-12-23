import type { LoadedAlert } from '@galvanigraph/engine';
import type { EnabledAlert } from '../services/alert.service.js';

export function loadedAlert({ id, name, enabled, trigger, channelIds, actions, subjectTemplate, bodyTemplate, reAlertIntervalMs, maxAlerts }: EnabledAlert): LoadedAlert {
  return {
    id, name, enabled, trigger, channelIds, subjectTemplate, bodyTemplate, reAlertIntervalMs, maxAlerts,
    actions: actions.map((a) => ({
      id: a.id, actionType: a.actionType as LoadedAlert['actions'][number]['actionType'], sealed: a.sealed, recipients: a.recipients, properties: a.properties,
    })),
  };
}
