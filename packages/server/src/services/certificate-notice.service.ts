// Which certificates are to be told of now: 30 days before one expires, 7 days before, and once it has (#204, D-661).

import { and, gt, isNull, lt, lte, ne, or } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { CERTIFICATE_NOTICE_DAYS, idSchema } from '@galvanigraph/core-models';
import { errorInfo, plural } from '@galvanigraph/core-util';
import { coversChannel, type CertificateNotice, type LoadedAlert } from '@galvanigraph/engine';
import { alertCertificateNotices } from '../db/schema/index.js';
import { resolveConfigReferences } from '../lib/config-references.js';
import { db } from '../lib/db.js';
import logger from '../lib/logger.js';
import { loadedAlert } from '../lib/loaded-alert.js';
import { valueOrThrow } from '../lib/service-error.js';
import { AlertService, type EnabledAlert } from './alert.service.js';
import { CertificateService, type CertificateSummary } from './certificate.service.js';
import { ConfigMapService } from './config-map.service.js';
import { certificatesInUse } from './connector-tls-resolver.js';
import { DeploymentRecordService, type DeployedConnectors } from './deployment-record.service.js';
import { SettingsService } from './settings.service.js';

const DAY_MS = 86_400_000;
/** Longer than a delivery takes with all its tries, and shorter than until the next check. */
const RESEND_AFTER_MS = 1_800_000;
/** What a line of a chat or a pager holds. The text names all of them. */
const NAMES_IN_SUMMARY = 3;

interface Use {
  readonly channels: ReadonlyMap<string, string>;
  /** The mail server of the alerts is trusted by it. */
  readonly byAlertEmail: boolean;
}

export interface DueNotice {
  /** With only the actions that are to send it. */
  readonly alert: LoadedAlert;
  readonly notice: CertificateNotice;
}

function dueStage(notAfter: Date, now: number): number | null {
  const left = notAfter.getTime() - now;
  return CERTIFICATE_NOTICE_DAYS.filter((days) => left <= days * DAY_MS).at(-1) ?? null;
}

function certificatesOf({ source, destinations }: DeployedConnectors, references: ReadonlyMap<string, string>): readonly string[] {
  return [source, ...destinations.filter((d) => d.enabled)].flatMap(({ connectorType, properties }) =>
    certificatesInUse(connectorType, resolveConfigReferences(properties, references)));
}

async function alertEmailCa(): Promise<string | null> {
  const stored = valueOrThrow(await SettingsService.getStoredValues(['smtp.host', 'smtp.ca_cert_id']));
  return (stored.get('smtp.host') && stored.get('smtp.ca_cert_id')) || null;
}

/** By certificate id: what runs with it. */
async function readUses(runs: (channelId: string) => boolean): Promise<ReadonlyMap<string, Use>> {
  const references = valueOrThrow(await ConfigMapService.references());
  const uses = new Map<string, { channels: Map<string, string>; byAlertEmail: boolean }>();
  const useOf = (id: string): { channels: Map<string, string>; byAlertEmail: boolean } => {
    // Postgres returns an id in lower case.
    const key = idSchema.safeParse(id).data ?? id;
    const use = uses.get(key) ?? { channels: new Map<string, string>(), byAlertEmail: false };
    uses.set(key, use);
    return use;
  };
  for (const deployed of valueOrThrow(await DeploymentRecordService.listDeployedConnectors())) {
    if (!deployed.enabled && !runs(deployed.channelId)) continue;
    for (const id of certificatesOf(deployed, references)) useOf(id).channels.set(deployed.channelId, deployed.name);
  }
  const ca = await alertEmailCa();
  if (ca !== null) useOf(ca).byAlertEmail = true;
  return uses;
}

/** Of a use, what the alert is for. Null: nothing. The alert email belongs to every channel, but what to do depends on it. */
function coveredBy(alert: LoadedAlert, use: Use | undefined): Use | null {
  if (use === undefined) return null;
  const { channels, byAlertEmail } = use;
  const covered = new Map([...channels].filter(([id]) => coversChannel(alert, id)));
  return covered.size > 0 || (byAlertEmail && alert.channelIds.length === 0) ? { channels: covered, byAlertEmail } : null;
}

function joined(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

function whenText(notAfter: Date, now: number): string {
  const on = notAfter.toISOString().slice(0, 16).replace('T', ' ');
  const left = notAfter.getTime() - now;
  return left <= 0 ? `expired on ${on} UTC` : `expires in ${plural(Math.ceil(left / DAY_MS), 'day')}, on ${on} UTC`;
}

/**
 * With a password saved, the CA of the alert email cannot be replaced in place (D-598), and another CA clears the
 * password. So the email goes first.
 */
function whatToDo(channels: number, byAlertEmail: boolean): string {
  const email = 'Add the new one on the Certificates page, choose it as Trust CA in the email settings and enter the password there again';
  if (channels === 0) return email;
  const deploy = `on the Certificates page and deploy ${channels === 1 ? 'that channel' : 'those channels'} again: until then the old one is used`;
  return byAlertEmail ? `${email}. Then replace this one too ${deploy}` : `Replace it ${deploy}`;
}

function noticeOf({ certificate, days, now }: Stage, { channels, byAlertEmail }: Use): CertificateNotice {
  const { id, name, notAfter, fingerprint } = certificate;
  const users = [...channels].sort(([, a], [, b]) => a.localeCompare(b));
  const names = users.map(([, channel]) => channel);
  const email = byAlertEmail ? ['the alert email of this server'] : [];
  const some = names.length > NAMES_IN_SUMMARY ? [...names.slice(0, NAMES_IN_SUMMARY - 1), `${String(names.length - NAMES_IN_SUMMARY + 1)} more channels`] : names;
  const when = whenText(notAfter, now);
  const usedBy = [...(names.length === 0 ? [] : [`${names.length === 1 ? 'the channel' : 'the channels'} ${joined(names)}`]), ...email];
  return {
    certificateId: id,
    occasion: `${id}:${fingerprint.replaceAll(':', '')}:${String(days)}`,
    summary: `The certificate "${name}" ${when}`,
    text: `The certificate "${name}" ${when}. It is used by ${joined(usedBy)}. ${whatToDo(names.length, byAlertEmail)}.`,
    usedBy: { ids: users.map(([channelId]) => channelId).join(', '), names: joined([...some, ...email]) },
    timestamp: now,
  };
}

type Action = EnabledAlert['actions'][number];

/** What is due of a certificate. */
interface Stage {
  readonly certificate: CertificateSummary;
  readonly days: number;
  readonly now: number;
}

/** Whether the action is to send this. It is then not given out again, unless it does not arrive: of two checks at once, one gets it. */
async function takeStage(action: Action, revision: number, { certificate, days, now }: Stage): Promise<boolean> {
  const { alertRevision, fingerprint, days: told, takenAt, deliveredAt } = alertCertificateNotices;
  const at = new Date(now);
  // A line in the log has nothing to wait for.
  const row = { alertRevision: revision, fingerprint: certificate.fingerprint, days, takenAt: at, deliveredAt: action.actionType === 'LOG' ? at : null };
  const lost = and(isNull(deliveredAt), lte(takenAt, new Date(now - RESEND_AFTER_MS)));
  const taken = await db.insert(alertCertificateNotices)
    .values({ actionId: action.id, certificateId: certificate.id, ...row })
    .onConflictDoUpdate({
      target: [alertCertificateNotices.actionId, alertCertificateNotices.certificateId],
      set: row,
      // A check that read the alert before its last change takes nothing.
      setWhere: and(lte(alertRevision, revision), or(lt(alertRevision, revision), ne(fingerprint, certificate.fingerprint), gt(told, days), lost))!,
    })
    .returning({ actionId: alertCertificateNotices.actionId });
  return taken.length > 0;
}

async function actionsToTell({ id, revision, actions }: EnabledAlert, stage: Stage): Promise<ReadonlySet<string>> {
  const taken = new Set<string>();
  for (const action of actions) {
    const result = await tryCatch(takeStage(action, revision, stage));
    if (!result.ok) logger.error({ alertId: id, certificateId: stage.certificate.id, ...errorInfo(result.error) }, 'Whether an alert has told of a certificate could not be read or written: it is tried again at the next check');
    else if (result.value) taken.add(action.id);
  }
  return taken;
}

export class CertificateNoticeService {
  /** Each is given out once, and again when it is not known half an hour later that it arrived. `runs`: whether a channel is deployed in this process. */
  static async takeDue(now: number, runs: (channelId: string) => boolean): Promise<Result<readonly DueNotice[]>> {
    return tryCatch(async () => {
      const alerts = valueOrThrow(await AlertService.listEnabled()).filter(({ trigger }) => trigger.type === 'CERTIFICATE_EXPIRY');
      if (alerts.length === 0) return [];
      const uses = await readUses(runs);
      const expiring = valueOrThrow(await CertificateService.getExpiring(CERTIFICATE_NOTICE_DAYS[0]));
      const due: DueNotice[] = [];
      for (const enabled of alerts) {
        const alert = loadedAlert(enabled);
        for (const certificate of expiring) {
          const use = coveredBy(alert, uses.get(certificate.id));
          const days = dueStage(certificate.notAfter, now);
          if (use === null || days === null) continue;
          const stage: Stage = { certificate, days, now };
          const taken = await actionsToTell(enabled, stage);
          if (taken.size > 0) due.push({ alert: { ...alert, actions: alert.actions.filter(({ id }) => taken.has(id)) }, notice: noticeOf(stage, use) });
        }
      }
      return due;
    });
  }
}
