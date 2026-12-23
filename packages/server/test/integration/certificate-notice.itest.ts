import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { AlertActionInput } from '@galvanigraph/core-models';
import type { AlertAction, CertificateNotice } from '@galvanigraph/engine';
import type { AlertView } from '../../src/services/alert.service.js';
import { deleteTestChannel, describeIntegration, insertTestChannel, loadServerModules, unwrap, type ServerModules } from './_setup.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MINUTE = 60_000;

interface Destination {
  readonly connectorType: string;
  readonly properties: Record<string, unknown>;
  readonly enabled?: boolean;
}

const EMAIL_FIRST = 'Add the new one on the Certificates page, choose it as Trust CA in the email settings and enter the password there again';

const httpsTo = (clientCertId: string): Destination => ({ connectorType: 'HTTP', properties: { scheme: 'HTTPS', tls: { clientCertId } } });

describeIntegration('SEC-CRT-02: what an alert is told of the certificates (#204, real Postgres)', () => {
  let mods: ServerModules;
  let AlertService: typeof import('../../src/services/alert.service.js').AlertService;
  let Records: typeof import('../../src/services/deployment-record.service.js').DeploymentRecordService;
  let Notices: typeof import('../../src/services/certificate-notice.service.js').CertificateNoticeService;
  const alerts: string[] = [];
  const channels: string[] = [];
  const certificates: string[] = [];
  let journal: typeof import('../../src/services/alert-delivery.service.js').AlertDeliveryService;
  let smtp: ReadonlyArray<{ readonly key: string; readonly value: string | null }>;

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ AlertService } = await import('../../src/services/alert.service.js'));
    ({ DeploymentRecordService: Records } = await import('../../src/services/deployment-record.service.js'));
    ({ CertificateNoticeService: Notices } = await import('../../src/services/certificate-notice.service.js'));
    ({ AlertDeliveryService: journal } = await import('../../src/services/alert-delivery.service.js'));
    smtp = (await mods.pool.query<{ key: string; value: string | null }>("SELECT key, value FROM system_settings WHERE key IN ('smtp.host', 'smtp.ca_cert_id')")).rows;
  });

  afterEach(async () => {
    await mods.pool.query("DELETE FROM system_settings WHERE key IN ('smtp.host', 'smtp.ca_cert_id') AND NOT key = ANY($1)", [smtp.map(({ key }) => key)]);
    for (const { key, value } of smtp) await setting(key, value);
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

  const setting = (key: string, value: string | null): Promise<unknown> =>
    mods.pool.query("INSERT INTO system_settings (key, value, category) VALUES ($1, $2, 'smtp') ON CONFLICT (key) DO UPDATE SET value = excluded.value", [key, value]);

  const expiresIn = (id: string, ms: number): Promise<unknown> => mods.pool.query('UPDATE certificates SET not_after = $2 WHERE id = $1', [id, new Date(Date.now() + ms)]);

  async function deployed(name: string, destinations: readonly Destination[], source: Partial<Destination> = {}): Promise<string> {
    const id = randomUUID();
    await insertTestChannel(mods, id);
    channels.push(id);
    await mods.pool.query('UPDATE channels SET enabled = true WHERE id = $1', [id]);
    const saved = unwrap(await Records.loadSaved(id));
    const channel = {
      ...saved.channel, name,
      ...(source.connectorType === undefined ? {} : { sourceConnectorType: source.connectorType }), sourceConnectorProperties: source.properties ?? {},
      destinations: destinations.map((d, i) => ({ enabled: true, ...d, metaDataId: i + 1 })),
    } as unknown as typeof saved.channel;
    unwrap(await Records.record({ ...saved, channel }, null));
    return id;
  }

  const mailTo = (...recipients: readonly string[]): AlertActionInput => ({ type: 'EMAIL', recipients: [...recipients] });

  async function alertFor(channelIds: readonly string[], actions: readonly AlertActionInput[] = [mailTo('oncall@example.test')]): Promise<AlertView> {
    const alert = unwrap(await AlertService.create({
      name: `itest-204-${randomUUID()}`, description: '', enabled: true, trigger: { type: 'CERTIFICATE_EXPIRY' }, channelIds: [...channelIds],
      actions: [...actions], subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    }));
    alerts.push(alert.id);
    return alert;
  }

  async function check({ id }: AlertView, inMs = 0, running: readonly string[] = []): Promise<ReadonlyArray<{ readonly notice: CertificateNotice; readonly actions: readonly AlertAction[] }>> {
    return unwrap(await Notices.takeDue(Date.now() + inMs, (channelId) => running.includes(channelId)))
      .filter(({ alert }) => alert.id === id).map(({ alert, notice }) => ({ notice, actions: alert.actions }));
  }

  /** What one check tells the alert. */
  const told = async (alert: AlertView): Promise<readonly CertificateNotice[]> => (await check(alert)).map(({ notice }) => notice);

  const deliveryOf = (alert: AlertView, action: AlertAction, certificateId: string) =>
    ({ id: randomUUID(), alert: { id: alert.id, name: alert.name }, action, channelId: null, certificateId, cleared: false }) as const;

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
    expect(notice?.text).toBe(`${notice?.summary ?? ''}. It is used by the channels ADT, Billing, Orders and Results. Replace it on the Certificates page and deploy those channels again: until then the old one is used.`);
    expect(notice?.usedBy.names).toBe('ADT, Billing and 2 more channels');
    const [results, adt, orders, billing] = users;
    expect(notice?.usedBy.ids).toBe([adt, billing, orders, results].join(', '));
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

  it('sends again what is not known to have arrived, and only through the action that it did not arrive by', async () => {
    const id = await certificate('partner', DAY);
    const alert = await alertFor([await deployed('Lab', [httpsTo(id)])], [mailTo('a@example.test'), mailTo('b@example.test')]);
    const [first] = await check(alert);
    expect(first?.actions.map(({ recipients }) => recipients)).toEqual([['a@example.test'], ['b@example.test']]);
    const [arrived, lost] = first!.actions as [AlertAction, AlertAction];
    await journal.opened(deliveryOf(alert, arrived, id));
    await journal.delivered(deliveryOf(alert, arrived, id));
    const failing = deliveryOf(alert, lost, id);
    await journal.opened(failing);
    await journal.failed({ ...failing, attempts: 4, error: new Error('mail server away') });

    expect(unwrap(await AlertService.getById(alert.id)).failures).toEqual([expect.objectContaining({ actionId: lost.id, error: 'mail server away' })]);
    expect(await check(alert, 29 * MINUTE)).toEqual([]);
    const [again] = await check(alert, 31 * MINUTE);
    expect(again?.actions.map(({ id: actionId }) => actionId)).toEqual([lost.id]);
    await journal.delivered(deliveryOf(alert, lost, id));
    expect(unwrap(await AlertService.getById(alert.id)).failures).toEqual([]);
    expect(await check(alert, 5 * HOUR)).toEqual([]);
  });

  it('tells nothing of a channel that was deleted, and of a disabled one only while it runs', async () => {
    const [disabled, deleted] = [await certificate('disabled', DAY), await certificate('deleted', DAY)];
    const [off, gone] = [await deployed('Off', [httpsTo(disabled)]), await deployed('Gone', [httpsTo(deleted)])];
    await mods.pool.query('UPDATE channels SET enabled = false WHERE id = $1', [off]);
    await mods.pool.query('UPDATE channels SET deleted_at = now() WHERE id = $1', [gone]);
    const alert = await alertFor([off, gone]);

    expect(await check(alert)).toEqual([]);
    expect((await check(alert, 0, [off])).map(({ notice }) => notice.certificateId)).toEqual([disabled]);
  });

  it('knows a certificate that a setting names in capitals or through the configuration map', async () => {
    const [capitals, mapped] = [await certificate('capitals', DAY), await certificate('mapped', DAY)];
    const name = `cert${randomUUID().replaceAll('-', '')}`;
    await mods.pool.query("INSERT INTO configuration (category, name, value) VALUES ('itest', $1, $2)", [name, mapped]);
    try {
      const alert = await alertFor([await deployed('Lab', [httpsTo(capitals.toUpperCase()), httpsTo(`\${itest.${name}}`)])]);
      expect([...await toldOf(alert)].sort()).toEqual([capitals, mapped].sort());
    } finally {
      await mods.pool.query('DELETE FROM configuration WHERE name = $1', [name]);
    }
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
    await setting('smtp.ca_cert_id', id);
    await setting('smtp.host', '');
    const all = await alertFor([]);
    expect(await toldOf(all)).not.toContain(id);
    await setting('smtp.host', 'mail.example.test');

    await alertFor([lab]);
    const due = unwrap(await Notices.takeDue(Date.now(), () => false)).filter(({ notice }) => notice.certificateId === id);
    expect(due.map(({ alert }) => alert.id)).toEqual([all.id]);
    const notice = due[0]?.notice;
    expect(notice?.text).toBe(`${notice?.summary ?? ''}. It is used by the alert email of this server. ${EMAIL_FIRST}.`);
    expect(notice?.usedBy).toEqual({ ids: '', names: 'the alert email of this server' });
  });

  it('puts the alert email first where channels use its CA too, as the CA cannot be replaced before', async () => {
    const id = await certificate('house-ca', DAY);
    const lab = await deployed('Lab', [httpsTo(id)]);
    await setting('smtp.ca_cert_id', id);
    await setting('smtp.host', 'mail.example.test');

    const [notice] = await told(await alertFor([lab]));

    expect(notice?.text).toBe(`${notice?.summary ?? ''}. It is used by the channel Lab and the alert email of this server. ${EMAIL_FIRST}. Then replace this one too on the Certificates page and deploy that channel again: until then the old one is used.`);
  });
});
