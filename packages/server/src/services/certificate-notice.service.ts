// Which certificates are to be told of now: 30 days before one expires, 7 days before, and once it has (#204, D-661).

import { sql } from 'drizzle-orm';
import { tryCatch, type Result } from 'stderr-lib';
import { CERTIFICATE_NOTICE_DAYS, idSchema } from '@galvanigraph/core-models';
import { errorInfo, plural } from '@galvanigraph/core-util';
import { coversChannel, type CertificateNotice, type LoadedAlert } from '@galvanigraph/engine';
import { alertCertificateNotices } from '../db/schema/index.js';
import { resolveConfigReferences } from '../lib/config-references.js';
import { db } from '../lib/db.js';
import logger from '../lib/logger.js';
import { loadedAlert } from '../lib/loaded-alert.js';
import { AlertService, type EnabledAlert } from './alert.service.js';
import { CertificateService, type CertificateSummary } from './certificate.service.js';
import { ConfigMapService } from './config-map.service.js';
import { certificatesInUse } from './connector-tls-resolver.js';
import { DeploymentRecordService, type DeployedConnectors } from './deployment-record.service.js';
import { SettingsService } from './settings.service.js';

const DAY_MS = 86_400_000;
/** What a line of a chat or a pager holds. The text names all of them. */
const NAMES_IN_SUMMARY = 3;

interface Use {
  readonly channels: ReadonlyMap<string, string>;
  /** The mail server of the alerts is trusted by it. */
  readonly byAlertEmail: boolean;
}

export interface DueNotice {
  readonly alert: LoadedAlert;
  readonly notice: CertificateNotice;
}

function valueOrThrow<T>(result: Result<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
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
async function readUses(): Promise<ReadonlyMap<string, Use>> {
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
    for (const id of certificatesOf(deployed, references)) useOf(id).channels.set(deployed.channelId, deployed.name);
  }
  const ca = await alertEmailCa();
  if (ca !== null) useOf(ca).byAlertEmail = true;
  return uses;
}

/** Of a use, what the alert is for. Null: nothing. The alert email belongs to every channel. */
function coveredBy(alert: LoadedAlert, use: Use | undefined): Use | null {
  if (use === undefined) return null;
  const { channels, byAlertEmail } = use;
  const covered = new Map([...channels].filter(([id]) => coversChannel(alert, id)));
  const email = byAlertEmail && alert.channelIds.length === 0;
  return covered.size > 0 || email ? { channels: covered, byAlertEmail: email } : null;
}

function joined(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

function whenText(notAfter: Date, now: number): string {
  const on = notAfter.toISOString().slice(0, 16).replace('T', ' ');
  const left = notAfter.getTime() - now;
  return left <= 0 ? `expired on ${on} UTC` : `expires in ${plural(Math.ceil(left / DAY_MS), 'day')}, on ${on} UTC`;
}

/** With a password saved, the CA of the alert email cannot be replaced in place (D-598). */
function whatToDo(channels: number, byAlertEmail: boolean): string {
  const email = 'Add the new one on the Certificates page and choose it as Trust CA in the email settings';
  if (channels === 0) return email;
  const replace = `Replace it on the Certificates page, then deploy ${channels === 1 ? 'that channel' : 'those channels'} again`;
  return byAlertEmail ? `${replace}. For the alert email: ${email.charAt(0).toLowerCase()}${email.slice(1)}` : replace;
}

function noticeOf({ id, name, notAfter }: CertificateSummary, { channels, byAlertEmail }: Use, now: number): CertificateNotice {
  const names = [...channels.values()].sort((a, b) => a.localeCompare(b));
  const email = byAlertEmail ? ['the alert email of this server'] : [];
  const some = names.length > NAMES_IN_SUMMARY ? [...names.slice(0, NAMES_IN_SUMMARY - 1), `${String(names.length - NAMES_IN_SUMMARY + 1)} more channels`] : names;
  const when = whenText(notAfter, now);
  const users = [...(names.length === 0 ? [] : [`${names.length === 1 ? 'the channel' : 'the channels'} ${joined(names)}`]), ...email];
  return {
    certificateId: id,
    summary: `The certificate "${name}" ${when}`,
    text: `The certificate "${name}" ${when}. It is used by ${joined(users)}. ${whatToDo(names.length, byAlertEmail)}.`,
    usedBy: { ids: [...channels.keys()].join(', '), names: joined([...some, ...email]) },
    timestamp: now,
  };
}

/** Whether this is new for the alert. It then counts as told, so that two checks at once tell it once. */
async function takeStage(alert: EnabledAlert, certificate: CertificateSummary, days: number): Promise<boolean> {
  const { alertRevision, fingerprint, days: told } = alertCertificateNotices;
  const row = { alertRevision: alert.revision, fingerprint: certificate.fingerprint, days, sentAt: new Date() };
  const taken = await db.insert(alertCertificateNotices)
    .values({ alertId: alert.id, certificateId: certificate.id, ...row })
    .onConflictDoUpdate({
      target: [alertCertificateNotices.alertId, alertCertificateNotices.certificateId],
      set: row,
      setWhere: sql`${alertRevision} <> ${alert.revision} OR ${fingerprint} <> ${certificate.fingerprint} OR ${told} > ${days}`,
    })
    .returning({ alertId: alertCertificateNotices.alertId });
  return taken.length > 0;
}

export class CertificateNoticeService {
  /** Each is given out once: the caller must send it. */
  static async takeDue(now: number): Promise<Result<readonly DueNotice[]>> {
    return tryCatch(async () => {
      // One without an action would count as told, and then say nothing once it has one.
      const alerts = valueOrThrow(await AlertService.listEnabled()).filter(({ trigger, actions }) => trigger.type === 'CERTIFICATE_EXPIRY' && actions.length > 0);
      if (alerts.length === 0) return [];
      const uses = await readUses();
      const expiring = valueOrThrow(await CertificateService.getExpiring(CERTIFICATE_NOTICE_DAYS[0]));
      const due: DueNotice[] = [];
      for (const enabled of alerts) {
        const alert = loadedAlert(enabled);
        for (const certificate of expiring) {
          const use = coveredBy(alert, uses.get(certificate.id));
          const days = dueStage(certificate.notAfter, now);
          if (use === null || days === null) continue;
          const taken = await tryCatch(takeStage(enabled, certificate, days));
          if (!taken.ok) logger.error({ alertId: alert.id, certificateId: certificate.id, ...errorInfo(taken.error) }, 'Whether an alert has told of a certificate could not be read or written: it is tried again at the next check');
          else if (taken.value) due.push({ alert, notice: noticeOf(certificate, use, now) });
        }
      }
      return due;
    });
  }
}
