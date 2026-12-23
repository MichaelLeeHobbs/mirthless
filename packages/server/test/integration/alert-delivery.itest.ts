import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertActionInput } from '@galvanigraph/core-models';
import type { AlertDelivery } from '@galvanigraph/engine';
import type { AlertView } from '../../src/services/alert.service.js';
import { describeIntegration, loadServerModules, unwrap, waitForBlocked, type ServerModules } from './_setup.js';

const EMAIL: AlertActionInput = { type: 'EMAIL', recipients: ['oncall@example.test'] };
const SECOND: AlertActionInput = { type: 'EMAIL', recipients: ['lead@example.test'] };

describeIntegration('what became of the deliveries of an alert (#336, real Postgres)', () => {
  let mods: ServerModules;
  let AlertService: typeof import('../../src/services/alert.service.js').AlertService;
  let journal: typeof import('../../src/services/alert-delivery.service.js').AlertDeliveryService;
  let alert: AlertView;

  beforeAll(async () => {
    mods = await loadServerModules();
    ({ AlertService } = await import('../../src/services/alert.service.js'));
    ({ AlertDeliveryService: journal } = await import('../../src/services/alert-delivery.service.js'));
  });

  beforeEach(async () => {
    alert = unwrap(await AlertService.create({
      name: `itest-336-${randomUUID()}`, description: '', enabled: true, trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null },
      channelIds: [], actions: [EMAIL, SECOND], subjectTemplate: null, bodyTemplate: null, reAlertIntervalMs: null, maxAlerts: null,
    }));
  });

  afterEach(async () => {
    await AlertService.delete(alert.id);
  });

  afterAll(async () => {
    await mods?.pool.end();
  });

  /** The first action's, or the one that has the recipient. */
  function deliveryOf(recipient = 'oncall@example.test'): AlertDelivery & { readonly channelId: string } {
    const action = alert.actions.find(({ recipients }) => recipients.includes(recipient))!;
    return {
      id: randomUUID(), alert: { id: alert.id, name: alert.name }, channelId: randomUUID(), cleared: false, subject: 'MRN-8675309', body: 'MRN-8675309',
      action: { id: action.id, actionType: 'EMAIL', recipients: action.recipients, properties: null },
      values: { alertName: alert.name, channelName: 'ADT', channelId: '', errorType: 'SOURCE_FILTER', summary: '', errorMessage: 'MRN-8675309', timestamp: undefined },
    };
  }

  const read = async (): Promise<AlertView> => unwrap(await AlertService.getById(alert.id));

  async function rows(): Promise<ReadonlyArray<Record<string, unknown>>> {
    return (await mods.pool.query<Record<string, unknown>>('SELECT * FROM alert_deliveries WHERE alert_id = $1', [alert.id])).rows;
  }

  async function eventsOf(channelId: string): Promise<ReadonlyArray<Record<string, unknown>>> {
    return (await mods.pool.query<Record<string, unknown>>("SELECT level, outcome, attributes FROM events WHERE channel_id = $1 AND name = 'ALERT_DELIVERY_FAILED'", [channelId])).rows;
  }

  async function failedOnce(delivery = deliveryOf()): Promise<void> {
    await journal.opened(delivery);
    await journal.failed({ ...delivery, attempts: 4, error: new Error('mail server away') });
  }

  it('MON-DLV-07: keeps a delivery that failed with the alert and in an event, without the text of the alert', async () => {
    const delivery = deliveryOf();

    await failedOnce(delivery);

    const failures = [{ actionId: delivery.action.id, at: expect.any(Date) as Date, attempts: 4, error: 'mail server away' }];
    expect((await read()).failures).toEqual(failures);
    const listed = unwrap(await AlertService.list({ page: 1, pageSize: 100 })).data.find(({ id }) => id === alert.id);
    expect(listed?.failures).toEqual(failures);
    const events = await eventsOf(delivery.channelId);
    expect(events).toEqual([{
      level: 'ERROR', outcome: 'FAILURE',
      attributes: { alertId: alert.id, alertName: alert.name, actionType: 'EMAIL', cleared: false, attempts: 4, error: 'mail server away', recipients: ['oncall@example.test'] },
    }]);
    expect(JSON.stringify([await rows(), events])).not.toContain('MRN-8675309');
  });

  it('shows no failure while a delivery is under way or tried again', async () => {
    const delivery = deliveryOf();
    await journal.opened(delivery);
    await journal.tried({ ...delivery, attempts: 1, error: new Error('mail server away') });

    expect((await read()).failures).toEqual([]);
    expect(await rows()).toMatchObject([{ id: delivery.id, attempts: 1, last_error: 'mail server away', failed_at: null }]);
  });

  it('keeps the last failure of each action', async () => {
    await failedOnce();
    await failedOnce(deliveryOf('lead@example.test'));
    const last = deliveryOf();
    await journal.failed({ ...last, attempts: 1, error: new Error('refused') });

    const { failures } = await read();
    expect(failures.map(({ actionId, error }) => [actionId, error])).toEqual([
      [deliveryOf('lead@example.test').action.id, 'mail server away'], [last.action.id, 'refused'],
    ]);
  });

  it('forgets the failure of an action once it delivers again, and leaves another delivery that is under way', async () => {
    await failedOnce();
    await failedOnce(deliveryOf('lead@example.test'));
    const other = deliveryOf();
    await journal.opened(other);
    const next = deliveryOf();
    await journal.opened(next);

    await journal.delivered(next);

    expect((await read()).failures.map(({ actionId }) => actionId)).toEqual([deliveryOf('lead@example.test').action.id]);
    expect((await rows()).map(({ id }) => id)).toContain(other.id);
  });

  it('forgets a delivery that was dropped, and not the failure before it', async () => {
    await failedOnce();
    const next = deliveryOf();
    await journal.opened(next);

    await journal.dropped(next);

    expect((await rows()).map(({ id }) => id)).not.toContain(next.id);
    expect((await read()).failures).toHaveLength(1);
  });

  describe('a save of the alert', () => {
    const save = async (actions: readonly AlertActionInput[]): Promise<AlertView> =>
      unwrap(await AlertService.update(alert.id, { actions: [...actions], revision: (await read()).revision }));

    it('keeps the ids of the actions it names, and the failure of one it does not change', async () => {
      await failedOnce();
      await failedOnce(deliveryOf('lead@example.test'));
      const first = deliveryOf().action.id;
      const second = deliveryOf('lead@example.test').action.id;

      const saved = await save([{ type: 'EMAIL', recipients: ['night@example.test'], id: second }, { ...EMAIL, id: first }]);

      expect(saved.actions.map(({ id }) => id)).toEqual([second, first]);
      expect(saved.failures.map(({ actionId }) => actionId)).toEqual([first]);
    });

    it('removes the actions it leaves out, with their failures, and adds those without an id', async () => {
      await failedOnce();

      const saved = await save([{ type: 'EMAIL', recipients: ['new@example.test'] }]);

      expect(saved.actions.map(({ recipients }) => recipients)).toEqual([['new@example.test']]);
      expect(await rows()).toEqual([]);
      expect((await save([])).actions).toEqual([]);
    });

    it.each([
      ['of no action of the alert', () => [{ ...EMAIL, id: randomUUID() }]],
      ['twice', () => [{ ...EMAIL, id: deliveryOf().action.id }, { ...SECOND, id: deliveryOf().action.id }]],
    ])('is refused with an id %s, and changes nothing', async (_what, actions) => {
      const refused = await AlertService.update(alert.id, { actions: actions(), revision: alert.revision });

      expect(refused.error).toMatchObject({ code: 'INVALID_INPUT' });
      expect(await read()).toEqual(alert);
    });
  });

  it('gives the action as it is now for another try, and none once the alert is off or the action is gone', async () => {
    const delivery = deliveryOf();
    unwrap(await AlertService.update(alert.id, { actions: [{ type: 'EMAIL', recipients: ['night@example.test'], id: delivery.action.id }], revision: alert.revision }));
    expect(await journal.currentAction(delivery)).toMatchObject({ id: delivery.action.id, recipients: ['night@example.test'] });

    unwrap(await AlertService.setEnabled(alert.id, false));
    expect(await journal.currentAction(delivery)).toBeNull();

    unwrap(await AlertService.setEnabled(alert.id, true));
    unwrap(await AlertService.update(alert.id, { actions: [], revision: (await read()).revision }));
    expect(await journal.currentAction(delivery)).toBeNull();
  });

  it('records a failure in an event when the action was removed meanwhile', async () => {
    const delivery = deliveryOf();
    await journal.opened(delivery);
    unwrap(await AlertService.update(alert.id, { actions: [], revision: alert.revision }));

    await journal.failed({ ...delivery, attempts: 1, error: new Error('refused') });

    expect(await rows()).toEqual([]);
    expect(await eventsOf(delivery.channelId)).toHaveLength(1);
  });

  it('waits for a delete of the alert instead of a deadlock with it', async () => {
    const delivery = deliveryOf();
    const deleting = await mods.pool.connect();
    await deleting.query('BEGIN');
    await deleting.query('SELECT id FROM alerts WHERE id = $1 FOR UPDATE', [alert.id]);

    const failing = journal.failed({ ...delivery, attempts: 1, error: new Error('refused') });
    try {
      await waitForBlocked(mods.pool, '');
      await deleting.query('DELETE FROM alerts WHERE id = $1', [alert.id]);
    } finally {
      await deleting.query('COMMIT');
      deleting.release();
    }

    await failing;
    expect(await eventsOf(delivery.channelId)).toHaveLength(1);
  });

  it('keeps one failure of an action when two of its deliveries fail at once', async () => {
    const saving = await mods.pool.connect();
    await saving.query('BEGIN');
    await saving.query('SELECT id FROM alerts WHERE id = $1 FOR UPDATE', [alert.id]);
    const deliveries = [deliveryOf(), deliveryOf(), deliveryOf()];
    const failing = Promise.all(deliveries.map((delivery) => journal.failed({ ...delivery, attempts: 1, error: new Error('refused') })));
    try {
      await waitForBlocked(mods.pool, '');
    } finally {
      await saving.query('COMMIT');
      saving.release();
    }
    await failing;

    expect((await read()).failures).toHaveLength(1);
    for (const { channelId } of deliveries) expect(await eventsOf(channelId)).toHaveLength(1);
  });

  it('waits for a save of the alert instead of a deadlock with it', async () => {
    const delivery = deliveryOf();
    await failedOnce();
    const saving = await mods.pool.connect();
    await saving.query('BEGIN');
    await saving.query('DELETE FROM alert_actions WHERE id = $1', [delivery.action.id]);

    const failing = journal.failed({ ...delivery, attempts: 1, error: new Error('refused') });
    try {
      await waitForBlocked(mods.pool, 'select "id" from "alert_actions"');
    } finally {
      await saving.query('COMMIT');
      saving.release();
    }

    await failing;
    expect(await eventsOf(delivery.channelId)).toHaveLength(1);
  });

  describe('at the start of the server', () => {
    const begunBefore = async ({ id }: AlertDelivery): Promise<void> => { await mods.pool.query("UPDATE alert_deliveries SET started_at = now() - interval '30 days' WHERE id = $1", [id]); };

    it('MON-DLV-07: records what the last process was still sending as failed, once', async () => {
      const delivery = deliveryOf();
      await journal.opened(delivery);
      await journal.tried({ ...delivery, attempts: 1, error: new Error('mail server away') });
      await begunBefore(delivery);

      unwrap(await journal.recordCutShort());
      unwrap(await journal.recordCutShort());

      expect((await read()).failures).toMatchObject([{ actionId: delivery.action.id, attempts: 1, error: expect.stringContaining('The last try: mail server away') as string }]);
      expect(await eventsOf(delivery.channelId)).toHaveLength(1);
    });

    it('records the others when one cannot be recorded, and says so', async () => {
      const [unrecordable, other] = [deliveryOf(), deliveryOf('lead@example.test')];
      for (const delivery of [unrecordable, other]) {
        await journal.opened(delivery);
        await begunBefore(delivery);
      }
      const { EventService } = await import('../../src/services/event.service.js');
      const write = EventService.createInTx.bind(EventService);
      const spy = vi.spyOn(EventService, 'createInTx').mockImplementation((tx, input) =>
        (input.channelId === unrecordable.channelId ? Promise.reject(new Error('disk full')) : write(tx, input)));
      try {
        expect((await journal.recordCutShort()).error?.message).toContain('disk full');
      } finally {
        spy.mockRestore();
      }

      expect((await read()).failures.map(({ actionId }) => actionId)).toEqual([other.action.id]);
    });

    it('leaves one that this process has begun', async () => {
      const delivery = deliveryOf();
      await journal.opened(delivery);

      unwrap(await journal.recordCutShort());

      expect((await read()).failures).toEqual([]);
      expect(await rows()).toHaveLength(1);
    });
  });
});
