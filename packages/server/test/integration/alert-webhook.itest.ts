// The secrets of a webhook action are stored encrypted and read back by nobody (D-528). Needs CONTENT_ENCRYPTION_KEY.

import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { WebhookActionInput } from '@galvanigraph/core-models';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AlertView } from '../../src/services/alert.service.js';
import { adminActor, apiCall, closeServer, describeIntegration, listen, loadServerModules, unwrap, userWithRole, type ServerModules, type TestUser } from './_setup.js';

const SIGNING_SECRET = `whsec_${randomBytes(32).toString('base64')}`;
const SECRETS = ['T0-PATH', 'Bearer T0KEN', 'R0UT1NG', SIGNING_SECRET];
const WEBHOOK: WebhookActionInput = {
  type: 'WEBHOOK', url: 'https://hooks.example.org/services/T0-PATH', method: 'POST',
  headers: [{ name: 'Authorization', value: 'Bearer T0KEN' }], key: 'R0UT1NG', signingSecret: SIGNING_SECRET,
  includeErrorText: false, whenCleared: false, body: '{"k":"${key}","s":"${summary}"}',
};
/** As the editor sends one that nobody changed. */
const UNCHANGED: WebhookActionInput = { type: 'WEBHOOK', method: 'POST', headers: [{ name: 'Authorization' }], includeErrorText: false, whenCleared: false, body: WEBHOOK.body };
const SHOWN = { method: 'POST', host: 'hooks.example.org', headerNames: ['Authorization'], hasKey: true, hasSigningSecret: true, includeErrorText: false, whenCleared: false, body: WEBHOOK.body };

describeIntegration('the webhook of an alert (#336, real Postgres)', () => {
  let mods: ServerModules;
  let server: Server;
  let base: string;
  let admin: TestUser;
  let journal: typeof import('../../src/services/alert-delivery.service.js').AlertDeliveryService;
  let backups: typeof import('../../src/services/server-backup.service.js').ServerBackupService;
  const made: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ AlertDeliveryService: journal } = await import('../../src/services/alert-delivery.service.js'));
    ({ ServerBackupService: backups } = await import('../../src/services/server-backup.service.js'));
    const { default: app } = await import('../../src/app.js');
    ({ server, base } = await listen(app));
    admin = await userWithRole(mods.pool, 'admin', null);
  });

  afterEach(async () => {
    await mods.pool.query('DELETE FROM alerts WHERE id = ANY($1::uuid[])', [made.splice(0)]);
  });

  afterAll(async () => {
    await closeServer(server);
    if (admin) await mods.pool.query('DELETE FROM users WHERE id = $1', [admin.id]);
    await mods?.pool.end();
  });

  const call = (method: string, path: string, body?: unknown) => apiCall<AlertView>(base, admin.token, method, path, body);

  async function create(...actions: readonly unknown[]): Promise<AlertView> {
    const answer = await call('POST', '/alerts', { name: `itest-336-${randomUUID()}`, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'] }, actions });
    expect(answer.status).toBe(201);
    made.push(answer.json.data!.id);
    return answer.json.data!;
  }

  const save = ({ id, revision }: AlertView, ...actions: readonly unknown[]) => call('PUT', `/alerts/${id}`, { revision, actions });

  async function sealedOf(alert: AlertView): Promise<string | null> {
    return (await mods.pool.query<{ sealed: string | null }>('SELECT sealed FROM alert_actions WHERE alert_id = $1', [alert.id])).rows[0]!.sealed;
  }

  it('SEC-CRD-01, SEC-CRD-03: is stored encrypted, and no answer or backup shows a secret of it', async () => {
    const created = await create(WEBHOOK);
    const { rows } = await mods.pool.query('SELECT * FROM alert_actions WHERE alert_id = $1', [created.id]);
    const { backup } = unwrap(await backups.exportBackup('integration test', await adminActor(mods.pool)));
    const answers = [created, (await save(created, { ...UNCHANGED, id: created.actions[0]!.id })).json, (await call('GET', `/alerts/${created.id}`)).json, (await call('GET', '/alerts?pageSize=100')).json];

    expect(created.actions).toEqual([{ id: expect.any(String) as string, actionType: 'WEBHOOK', recipients: [], properties: SHOWN }]);
    const shown = JSON.stringify([answers, rows, backup.alerts]);
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
    expect(JSON.stringify([answers, backup.alerts])).not.toMatch(/sealed|enc:v1/);
  });

  describe('a save', () => {
    it('keeps the stored secrets it leaves out, and the failure of a webhook it does not change', async () => {
      const created = await create(WEBHOOK);
      const action = created.actions[0]!;
      const before = await sealedOf(created);
      const delivery = { id: randomUUID(), alert: { id: created.id, name: created.name }, channelId: randomUUID(), cleared: false, action: { ...action, actionType: 'WEBHOOK' as const } };
      await journal.opened(delivery);
      await journal.failed({ ...delivery, attempts: 4, error: new Error('HTTP 503 from hooks.example.org') });

      const kept = await save(created, { ...UNCHANGED, id: action.id });

      expect(kept.json.data).toMatchObject({ actions: [action], failures: [{ actionId: action.id, error: 'HTTP 503 from hooks.example.org' }] });
      expect(await sealedOf(created)).toBe(before);

      const changed = await save(kept.json.data!, { ...UNCHANGED, id: action.id, key: 'AN0THER' });
      expect(changed.json.data).toMatchObject({ actions: [action], failures: [] });
      expect(await sealedOf(created)).not.toBe(before);
    });

    it('is refused when it names another server without the secrets, and changes nothing', async () => {
      const created = await create(WEBHOOK);
      const before = await sealedOf(created);

      const answer = await save(created, { ...UNCHANGED, id: created.actions[0]!.id, url: 'https://elsewhere.example.org/' });

      expect(answer).toMatchObject({ status: 400, json: { error: { code: 'INVALID_INPUT', message: expect.stringMatching(/^Enter the value of the header Authorization again/) as string } } });
      expect(await sealedOf(created)).toBe(before);
    });

    it('gives a new action none of the secrets of another', async () => {
      const created = await create(WEBHOOK);
      expect(await save(created, UNCHANGED)).toMatchObject({ status: 400, json: { error: { message: 'Enter the URL of the webhook' } } });
    });

    it('forgets the secrets when the action becomes an email', async () => {
      const created = await create(WEBHOOK);
      expect((await save(created, { id: created.actions[0]!.id, type: 'EMAIL', recipients: ['oncall@example.test'] })).status).toBe(200);
      expect(await sealedOf(created)).toBeNull();
    });
  });

  it('refuses a loopback address', async () => {
    const answer = await call('POST', '/alerts', { name: 'itest-336', trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'] }, actions: [{ ...WEBHOOK, url: 'http://127.0.0.1:3000/' }] });
    expect(answer).toMatchObject({ status: 400, json: { error: { message: 'A webhook cannot be sent to 127.0.0.1: it is a loopback or reserved address' } } });
  });

  describe('a restore', () => {
    async function restored(alert: AlertView, change: () => Promise<unknown>) {
      const { backup } = unwrap(await backups.exportBackup('integration test'));
      await change();
      const nothing = { channels: [], users: [], settings: [], resources: [], channelGroups: [], tags: [], channelDependencies: [], configMap: [], globalMap: [], groupMemberships: [], tagAssignments: [], codeTemplateLibraries: [], codeTemplates: [] };
      const result = unwrap(await backups.restoreBackup({ ...backup, ...nothing, alerts: backup.alerts.filter(({ id }) => id === alert.id) }, 'OVERWRITE'));
      const { rows } = await mods.pool.query<{ id: string }>('SELECT id FROM alerts WHERE name = $1', [alert.name]);
      made.push(...rows.map(({ id }) => id));
      return { errors: result.sections.find(({ section }) => section === 'alerts')?.errors, now: (await call('GET', `/alerts/${rows[0]!.id}`)).json.data! };
    }

    it('puts the webhook back onto the same one, with the secrets that are stored', async () => {
      const created = await create(WEBHOOK);
      const before = await sealedOf(created);

      const { errors, now } = await restored(created, () => save(created, { ...UNCHANGED, id: created.actions[0]!.id, method: 'PUT', body: '{}' }));

      expect(errors).toEqual([]);
      expect(now.actions).toEqual(created.actions);
      expect(await sealedOf(created)).toBe(before);
    });

    it('puts no body onto another webhook of the same host, and leaves out the one that is gone', async () => {
      const lab = { ...WEBHOOK, url: 'https://hooks.example.org/lab', includeErrorText: true, body: '{"lab":"${errorMessage}"}' };
      const vendor = { ...WEBHOOK, url: 'https://hooks.example.org/vendor', body: '{"vendor":"${summary}"}' };
      const created = await create(lab, vendor);
      const [first, second] = created.actions;

      const swapped = await restored(created, () => save(created, { ...UNCHANGED, id: second!.id, body: vendor.body }, { ...UNCHANGED, id: first!.id, includeErrorText: true, body: lab.body }));
      expect(swapped.errors).toEqual([]);
      expect(swapped.now.actions).toEqual(created.actions);

      const gone = await restored(swapped.now, () => save(swapped.now, { ...UNCHANGED, id: second!.id, body: vendor.body }));
      expect(gone.errors).toEqual([expect.stringContaining('without its webhook to hooks.example.org')]);
      expect(gone.now.actions).toEqual([second]);
    });

    it('restores an alert that is gone without its webhook, and says so', async () => {
      const created = await create(WEBHOOK, { type: 'EMAIL', recipients: ['oncall@example.test'] });

      const { errors, now } = await restored(created, () => call('DELETE', `/alerts/${created.id}`));

      expect(errors).toEqual([`Alert "${created.name}" was restored without its webhook to hooks.example.org: a backup holds no URL or secret. Add the webhook again.`]);
      expect(now.actions).toMatchObject([{ actionType: 'EMAIL' }]);
    });
  });
});
