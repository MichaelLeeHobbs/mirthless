import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { CertificateNotice } from '@galvanigraph/engine';
import type { AlertView } from '../../src/services/alert.service.js';
import { deleteTestChannel, describeIntegration, insertTestChannel, loadServerModules, unwrap, type ServerModules } from './_setup.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

interface Destination {
  readonly connectorType: string;
  readonly properties: Record<string, unknown>;
  readonly enabled?: boolean;
}

const httpsTo = (clientCertId: string): Destination => ({ connectorType: 'HTTP', properties: { scheme: 'HTTPS', tls: { clientCertId } } });

describeIntegration('SEC-CRT-02: what an alert is told of the certificates (#204, real Postgres)', () => {
  let mods: ServerModules;
  let AlertService: typeof import('../../src/services/alert.service.js').AlertService;
  let Records: typeof import('../../src/services/deployment-record.service.js').DeploymentRecordService;
  let Notices: typeof import('../../src/services/certificate-notice.service.js').CertificateNoticeService;
  const alerts: string[] = [];
  const channels: string[] = [];
  const certificates: string[] = [];
  let smtp: ReadonlyArray<{ readonly key: string; readonly value: string | null }>;

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ AlertService } = await import('../../src/services/alert.service.js'));
    ({ DeploymentRecordService: Records } = await import('../../src/services/deployment-record.service.js'));
    ({ CertificateNoticeService: Notices } = await import('../../src/services/certificate-notice.service.js'));
    smtp = (await mods.pool.query<{ key: string; value: string | null }>("SELECT key, value FROM system_settings WHERE key IN ('smtp.host', 'smtp.ca_cert_id')")).rows;
  });

  afterEach(async () => {
    for (const { key, value } of smtp) await mods.pool.query('UPDATE system_settings SET value = $2 WHERE key = $1', [key, value]);
    for (const id of alerts.splice(0)) await AlertService.delete(id);
    for (const id of channels.splice(0)) await deleteTestChannel(mods, id);
    await mods.pool.query('DELETE FROM certificates WHERE id = ANY($1)', [certificates.splice(0)]);
  });

  afterAll(async () => { await mods?.pool.end(); });

  async function certificate(name: string, expiresInMs: number): Promise<string> {
    const { rows } = await mods.pool.query<{ id: string }>(
      `INSERT INTO certificates (name, type, certificate_pem, fingerprint, issuer, subject, not_before, not_after)
       VALUES ($1, 'CLIENT', 'pem', $2, 'i', 's', now() - interval '1 year', $3) RETURNING id`,
      [`${name}-${randomUUID()}`, randomUUID(), new Date(Date.now() + expiresInMs)],
    );
    certificates.push(rows[0]!.id);
    return rows[0]!.id;
  }

  const expiresIn = (id: string, ms: number): Promise<unknown> => mods.pool.query('UPDATE certificates SET not_after = $2 WHERE id = $1', [id, new Date(Date.now() + ms)]);

  async function deployed(name: string, destinations: readonly Destination[], source: Partial<Destination> = {}): Promise<string> {
    const id = randomUUID();
    await insertTestChannel(mods, id);
    channels.push(id);
    const saved = unwrap(await Records.loadSaved(id));
    const channel = {
      ...saved.channel, name,
      ...(source.connectorType === undefined ? {} : { sourceConnectorType: source.connectorType }), sourceConnectorProperties: source.properties ?? {},
      destinations: destinations.map((d, i) => ({ enabled: true, ...d, metaDataId: i + 1 })),
    } as unknown as typeof saved.channel;
    unwrap(await Records.record({ ...saved, channel }, null));
    return id;
  }

  async function alertFor(channelIds: readonly string[], recipients: readonly string[] = ['oncall@example.test']): Promise<AlertView> {
    const alert = unwrap(await AlertService.create({
      name: `itest-204-${randomUUID()}`, description: '', enabled: true, trigger: { type: 'CERTIFICATE_EXPIRY' }, channelIds: [...channelIds],
      actions: recipients.length === 0 ? [] : [{ type: 'EMAIL', recipients: [...recipients] }], subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    }));
    alerts.push(alert.id);
    return alert;
  }

  /** What one check tells the alert. */
  async function told({ id }: AlertView): Promise<readonly CertificateNotice[]> {
    return unwrap(await Notices.takeDue(Date.now())).filter(({ alert }) => alert.id === id).map(({ notice }) => notice);
  }

  const toldOf = async (alert: AlertView): Promise<readonly string[]> => (await told(alert)).map(({ certificateId }) => certificateId);

  it('tells once at each of 30 days, 7 days and the expiry, and never again', async () => {
    const id = await certificate('partner', 31 * DAY);
    const alert = await alertFor([await deployed('Lab', [httpsTo(id)])]);
    expect(await toldOf(alert)).toEqual([]);

    for (const left of [30 * DAY - HOUR, 7 * DAY - HOUR, -HOUR]) {
      await expiresIn(id, left);
      expect(await toldOf(alert), `with ${String(left / DAY)} days left`).toEqual([id]);
      expect(await toldOf(alert)).toEqual([]);
    }
    await expiresIn(id, -40 * DAY);
    expect(await toldOf(alert)).toEqual([]);
  });

  it('tells of one that is found late only once, at the stage it has reached', async () => {
    const id = await certificate('partner', 3 * DAY - HOUR);
    const alert = await alertFor([await deployed('Lab', [httpsTo(id)])]);

    const [notice] = await told(alert);

    expect(notice?.summary).toMatch(/^The certificate "partner-[-0-9a-f]+" expires in 3 days, on \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
    expect(await told(alert)).toEqual([]);
  });

  it('tells once of a certificate that several channels use, and names them all', async () => {
    const id = await certificate('partner', 5 * DAY);
    const users = [await deployed('Results', [httpsTo(id)]), await deployed('ADT', [httpsTo(id)]), await deployed('Orders', [httpsTo(id)]), await deployed('Billing', [httpsTo(id)])];
    const alert = await alertFor(users);

    const [notice, another] = await told(alert);

    expect(another).toBeUndefined();
    expect(notice?.text).toBe(`${notice?.summary ?? ''}. It is used by the channels ADT, Billing, Orders and Results. Replace it on the Certificates page, then deploy those channels again.`);
    expect(notice?.usedBy.names).toBe('ADT, Billing and 2 more channels');
    expect(notice?.usedBy.ids.split(', ').sort()).toEqual([...users].sort());
  });

  it('tells only of what a deployed channel of the alert connects with', async () => {
    const [used, listener, off, disabled, undeployed, elsewhere, unused] = await Promise.all(
      ['used', 'listener', 'off', 'disabled', 'undeployed', 'elsewhere', 'unused'].map((name) => certificate(name, DAY)),
    ) as [string, string, string, string, string, string, string];
    const lab = await deployed('Lab', [
      httpsTo(used), { connectorType: 'HTTP', properties: { scheme: 'HTTP', tls: { clientCertId: off } } }, { ...httpsTo(disabled), enabled: false },
    ], { connectorType: 'HTTP', properties: { scheme: 'HTTPS', tls: { serverCertId: listener } } });
    const gone = await deployed('Gone', [httpsTo(undeployed)]);
    unwrap(await Records.markUndeployed(gone, true));
    await deployed('Other', [httpsTo(elsewhere)]);

    expect([...await toldOf(await alertFor([lab, gone]))].sort()).toEqual([used, listener].sort());
    const everywhere = await toldOf(await alertFor([]));
    expect(everywhere).toEqual(expect.arrayContaining([used, listener, elsewhere]));
    for (const id of [off, disabled, undeployed, unused]) expect(everywhere).not.toContain(id);
  });

  it('tells again of a certificate that was replaced, once that one expires', async () => {
    const id = await certificate('partner', DAY);
    const alert = await alertFor([await deployed('Lab', [httpsTo(id)])]);
    expect(await toldOf(alert)).toEqual([id]);

    await mods.pool.query('UPDATE certificates SET fingerprint = $2 WHERE id = $1', [id, randomUUID()]);
    await expiresIn(id, 90 * DAY);
    expect(await toldOf(alert)).toEqual([]);
    await expiresIn(id, 29 * DAY);
    expect(await toldOf(alert)).toEqual([id]);
  });

  it('tells an alert again that was changed, and one without an action not until it has one', async () => {
    const id = await certificate('partner', DAY);
    const alert = await alertFor([await deployed('Lab', [httpsTo(id)])], []);
    expect(await toldOf(alert)).toEqual([]);

    const changed = unwrap(await AlertService.update(alert.id, { revision: alert.revision, actions: [{ type: 'EMAIL', recipients: ['a@example.test'] }] }));
    expect(await toldOf(alert)).toEqual([id]);
    unwrap(await AlertService.update(alert.id, { revision: changed.revision, actions: [{ type: 'EMAIL', recipients: ['b@example.test'] }] }));
    expect(await toldOf(alert)).toEqual([id]);
    expect(await toldOf(alert)).toEqual([]);
  });

  it('gives a notice to one of two checks at the same moment', async () => {
    const id = await certificate('partner', DAY);
    const alert = await alertFor([await deployed('Lab', [httpsTo(id)])]);

    expect((await Promise.all([toldOf(alert), toldOf(alert)])).flat()).toEqual([id]);
  });

  it('tells an alert on every channel, and no other, of the CA of the alert email', async () => {
    const id = await certificate('mail-ca', DAY);
    const lab = await deployed('Lab', []);
    const set = (key: string, value: string): Promise<unknown> => mods.pool.query('UPDATE system_settings SET value = $2 WHERE key = $1', [key, value]);
    await set('smtp.ca_cert_id', id);
    await set('smtp.host', '');
    const all = await alertFor([]);
    expect(await toldOf(all)).not.toContain(id);
    await set('smtp.host', 'mail.example.test');

    expect(await toldOf(await alertFor([lab]))).toEqual([]);
    const notice = (await told(all)).find(({ certificateId }) => certificateId === id);
    expect(notice?.text).toBe(`${notice?.summary ?? ''}. It is used by the alert email of this server. Add the new one on the Certificates page and choose it as Trust CA in the email settings.`);
    expect(notice?.usedBy).toEqual({ ids: '', names: 'the alert email of this server' });
  });
});
