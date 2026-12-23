// What an import of a Mirth file does to channels that are here already (#418).

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { acceptMirthDraft, isOpenMirthDraft, mirthDraftText, readMirthDraft, updateChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

interface Stored {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly revision: number;
  readonly targets: readonly (string | null)[];
}

describeIntegration('Mirth import over channels that are here (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let MirthImportService: typeof import('../../src/services/mirth-import.service.js').MirthImportService;
  let ChannelExportService: typeof import('../../src/services/channel-export.service.js').ChannelExportService;
  let ChannelImportService: typeof import('../../src/services/channel-import.service.js').ChannelImportService;
  let AuditService: typeof import('../../src/services/audit.service.js').AuditService;
  const run = randomUUID();

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ AuditService } = await import('../../src/services/audit.service.js'));
    ({ MirthImportService } = await import('../../src/services/mirth-import.service.js'));
    ({ ChannelExportService } = await import('../../src/services/channel-export.service.js'));
    ({ ChannelImportService } = await import('../../src/services/channel-import.service.js'));
  });

  afterAll(async () => {
    const made = await mods?.pool.query<{ id: string }>('SELECT id FROM channels WHERE name LIKE $1', [`${run}%`]);
    for (const { id } of made?.rows ?? []) await deleteTestChannel(mods, id);
    await mods?.pool.query('DELETE FROM users WHERE id = $1::uuid', [actor?.userId]);
    await mods?.pool.end();
  });

  const channelXml = (id: string, name: string, source: string, destinations = ''): string => `<channel version="4.5.0"><id>${id}</id><name>${run} ${name}</name><sourceConnector version="4.5.0">${source}</sourceConnector><destinationConnectors>${destinations}</destinationConnectors><properties version="4.5.0"/></channel>`;
  const CHANNEL_READER = '<properties class="com.mirth.connect.connectors.vm.VmReceiverProperties" version="4.5.0"/><transportName>Channel Reader</transportName>';
  const fileReader = (extra = ''): string => `<properties class="com.mirth.connect.connectors.file.FileReceiverProperties" version="4.5.0"><scheme>FILE</scheme><host>/data/in</host><fileFilter>*</fileFilter><afterProcessingAction>DELETE</afterProcessingAction>${extra}</properties><transportName>File Reader</transportName>`;
  const channelWriter = (n: number, target: string): string => `<connector version="4.5.0"><metaDataId>${String(n)}</metaDataId><name>W${String(n)}</name><enabled>true</enabled><transportName>Channel Writer</transportName><properties class="com.mirth.connect.connectors.vm.VmDispatcherProperties" version="4.5.0"><channelId>${target}</channelId></properties></connector>`;

  async function stored(name: string): Promise<readonly Stored[]> {
    const { rows } = await mods.pool.query<Stored>(
      `SELECT c.id, c.name, c.enabled, c.revision,
              COALESCE((SELECT json_agg(k.properties->>'targetChannelId' ORDER BY k.meta_data_id) FROM channel_connectors k WHERE k.channel_id = c.id), '[]') AS targets
       FROM channels c WHERE c.name = $1 AND c.deleted_at IS NULL ORDER BY c.created_at`, [`${run} ${name}`]);
    return rows;
  }

  async function importXml(xml: string, collisionMode: 'SKIP' | 'OVERWRITE' | 'RENAME'): Promise<{ readonly created: number; readonly updated: number; readonly errors: readonly string[] }> {
    return unwrap(await MirthImportService.importFromXml(xml, { collisionMode, dryRun: false }, actor)).importResult;
  }

  async function copyOf(name: string, originalId: string): Promise<Stored> {
    const copy = (await stored(name)).find((c) => c.id !== originalId);
    if (!copy) throw new Error(`${name} has no copy`);
    return copy;
  }

  it('keeps a revision of each channel that it makes (CHAN-REV-01)', async () => {
    const id = randomUUID();
    expect(await importXml(channelXml(id, 'kept', CHANNEL_READER), 'SKIP')).toMatchObject({ created: 1, errors: [] });
    const { rows } = await mods.pool.query('SELECT revision, comment, user_id FROM channel_revisions WHERE channel_id = $1', [id]);
    expect(rows).toEqual([{ revision: 1, comment: 'Imported', user_id: actor.userId }]);
  });

  it('points the copies\' Channel Writers at each other, and leaves the originals and other targets alone', async () => {
    const [a, b, elsewhere] = [randomUUID(), randomUUID(), randomUUID()];
    const file = `<list>${channelXml(a, 'A', CHANNEL_READER, channelWriter(1, b.toUpperCase()) + channelWriter(2, elsewhere) + channelWriter(3, a))}${channelXml(b, 'B', CHANNEL_READER)}</list>`;
    expect(await importXml(file, 'SKIP')).toMatchObject({ created: 2, errors: [] });
    expect(await importXml(file, 'RENAME')).toMatchObject({ created: 2, errors: [] });

    const copyA = await copyOf('A', a);
    const copyB = await copyOf('B', b);
    expect(copyA.targets).toEqual([copyB.id, elsewhere, copyA.id]);
    expect((await stored('A')).find((c) => c.id === a)?.targets).toEqual([b, elsewhere, a]);
  });

  it('points a new channel\'s writer at the copy of a channel that was here', async () => {
    const [d, e] = [randomUUID(), randomUUID()];
    await importXml(channelXml(e, 'E', CHANNEL_READER), 'SKIP');
    const file = `<list>${channelXml(d, 'D', CHANNEL_READER, channelWriter(1, e))}${channelXml(e, 'E', CHANNEL_READER)}</list>`;
    expect(await importXml(file, 'RENAME')).toMatchObject({ created: 2, errors: [] });
    const copyE = await copyOf('E', e);
    expect(await stored('D')).toMatchObject([{ id: d, targets: [copyE.id] }]);
  });

  it('does the same for a GalvaniGraph export imported as new channels', async () => {
    const [x, y] = [randomUUID(), randomUUID()];
    expect(await importXml(`<list>${channelXml(x, 'X', CHANNEL_READER, channelWriter(1, y))}${channelXml(y, 'Y', CHANNEL_READER)}</list>`, 'SKIP')).toMatchObject({ created: 2 });
    const entries = [x, y].map(async (id) => unwrap(await ChannelExportService.exportChannel(id)).channels[0]!);
    const result = unwrap(await ChannelImportService.importChannels(await Promise.all(entries), 'CREATE_NEW', actor));
    expect(result).toMatchObject({ created: 2, errors: [] });
    expect((await copyOf('X', x)).targets).toEqual([(await copyOf('Y', y)).id]);
  });

  it('refuses to overwrite an enabled channel with one that must not run yet, and leaves it as it was', async () => {
    const id = randomUUID();
    await importXml(channelXml(id, 'Reader', fileReader()), 'SKIP');
    const before = await stored('Reader');
    expect(before).toMatchObject([{ id, enabled: true }]);

    const held = channelXml(id, 'Reader', fileReader('<fileSizeMinimum>1000</fileSizeMinimum>'));
    const refused = await importXml(held, 'OVERWRITE');
    expect(refused).toMatchObject({ created: 0, updated: 0 });
    expect(refused.errors).toHaveLength(1);
    expect(refused.errors[0]).toContain('file size range');
    expect(refused.errors[0]).toContain('Disable the channel');
    expect(await stored('Reader')).toEqual(before);

    await mods.pool.query('UPDATE channels SET enabled = false WHERE id = $1::uuid', [id]);
    expect(await importXml(held, 'OVERWRITE')).toMatchObject({ updated: 1, errors: [] });
    expect(await stored('Reader')).toMatchObject([{ id, enabled: false }]);
  });

  it('refuses it for a channel disabled in Mirth too, since the overwrite would leave it enabled here', async () => {
    const id = randomUUID();
    await importXml(channelXml(id, 'Off', fileReader()), 'SKIP');
    const held = channelXml(id, 'Off', fileReader('<fileSizeMinimum>1000</fileSizeMinimum>')).replace('</channel>', '<exportData><metadata><enabled>false</enabled></metadata></exportData></channel>');
    expect((await importXml(held, 'OVERWRITE')).errors).toHaveLength(1);
  });

  it('says which channels are here before it imports, and then the id and the outcome of each', async () => {
    const [kept, held, fresh] = [randomUUID(), randomUUID(), randomUUID()];
    const range = '<fileSizeMinimum>1000</fileSizeMinimum>';
    const file = (names: readonly [string, string, string]): string => `<list>${channelXml(kept, names[0], fileReader())}${channelXml(held, names[1], fileReader(range))}${channelXml(fresh, names[2], fileReader())}</list>`;
    await importXml(channelXml(kept, 'Kept', fileReader()), 'SKIP');
    await importXml(channelXml(held, 'Held', fileReader()), 'SKIP');
    const report = async (collisionMode: 'SKIP' | 'OVERWRITE', dryRun: boolean): Promise<readonly unknown[]> =>
      unwrap(await MirthImportService.importFromXml(file(['Kept', 'Held', 'Fresh']), { collisionMode, dryRun }, actor)).convertResult.reports.map(({ id, isHere, outcome }) => [id, isHere, outcome]);

    expect(await report('OVERWRITE', true)).toEqual([[kept, true, null], [held, true, null], [fresh, false, null]]);
    expect(await stored('Fresh')).toEqual([]);
    expect(await report('OVERWRITE', false)).toEqual([[kept, true, 'updated'], [held, true, 'failed'], [fresh, false, 'created']]);
    expect(await report('SKIP', false)).toEqual([[kept, true, 'skipped'], [held, true, 'skipped'], [fresh, true, 'skipped']]);
  });

  it('gives each of two channels with one id in the file the id it has here', async () => {
    const id = randomUUID();
    const twice = `<list>${channelXml(id, 'First', CHANNEL_READER)}${channelXml(id, 'Second', CHANNEL_READER)}</list>`;
    const { reports } = unwrap(await MirthImportService.importFromXml(twice, { collisionMode: 'RENAME', dryRun: false }, actor)).convertResult;
    expect(reports.map((r) => r.id)).toEqual([(await stored('First'))[0]?.id, (await stored('Second'))[0]?.id]);
    expect(new Set(reports.map((r) => r.id)).size).toBe(2);
  });

  it('overwrites an enabled channel that nothing holds, and leaves it enabled (D-328)', async () => {
    const id = randomUUID();
    await importXml(channelXml(id, 'Plain', fileReader()), 'SKIP');
    expect(await importXml(channelXml(id, 'Plain', fileReader()), 'OVERWRITE')).toMatchObject({ updated: 1, errors: [] });
    expect(await stored('Plain')).toMatchObject([{ id, enabled: true }]);
  });

  const JS_STEP = '<transformer version="4.5.0"><elements><com.mirth.connect.plugins.javascriptstep.JavaScriptStep version="4.5.0"><name>Map</name><sequenceNumber>0</sequenceNumber><enabled>true</enabled><script>channelMap.put(&apos;a&apos;, &apos;b&apos;);</script></com.mirth.connect.plugins.javascriptstep.JavaScriptStep></elements><inboundDataType>HL7V2</inboundDataType><outboundDataType>HL7V2</outboundDataType></transformer>';

  async function accepted(channelId: string): Promise<readonly Record<string, unknown>[]> {
    const { rows } = await mods.pool.query<{ user_id: string; attributes: Record<string, unknown> }>(
      "SELECT user_id, attributes FROM audit_log WHERE action = 'MIRTH_DRAFT_ACCEPTED' AND channel_id = $1::uuid ORDER BY id", [channelId]);
    return rows.map(({ user_id: userId, attributes }) => ({ userId, ...attributes }));
  }

  const kept = async (channelId: string): Promise<readonly number[]> =>
    (await mods.pool.query<{ revision: number }>('SELECT revision FROM channel_revisions WHERE channel_id = $1 ORDER BY revision', [channelId])).rows.map((r) => r.revision);

  it('keeps a channel off while its script is a draft, records who accepts it, and keeps that script when the file comes again', async () => {
    const id = randomUUID();
    const file = channelXml(id, 'Drafted', CHANNEL_READER + JS_STEP);
    await importXml(file, 'SKIP');
    const channel = unwrap(await mods.ChannelService.getById(id));
    const [step] = channel.transformers[0]!.steps;
    expect(channel.enabled).toBe(false);
    expect(step!.key).toMatch(/^[a-z0-9]{8}$/);
    expect(readMirthDraft(step!.script!)).toMatchObject({ script: "$c('a', 'b');", original: "channelMap.put('a', 'b');" });
    for (const enable of [() => mods.ChannelService.setEnabled(id, true, actor), () => mods.ChannelService.update(id, { revision: channel.revision, enabled: true, description: 'mine' }, actor)]) {
      expect((await enable()).error?.message).toContain('Source transformer step "Map" is a draft made from a Mirth script');
      expect(unwrap(await mods.ChannelService.getById(id))).toEqual(channel);
      expect(await kept(id)).toEqual([channel.revision]);
    }

    const mine = acceptMirthDraft(step!.script!).replace("'b');", "'mine');");
    const transformers = channel.transformers.map((t) => ({ connectorId: t.connectorId, metaDataId: null, inboundDataType: t.inboundDataType, outboundDataType: t.outboundDataType, inboundProperties: {}, outboundProperties: {}, inboundTemplate: null, outboundTemplate: null, steps: t.steps.map(({ id: _id, ...s }) => ({ ...s, script: mine })) }));
    const save = updateChannelSchema.parse({ revision: channel.revision, transformers });
    const recording = vi.spyOn(AuditService, 'recordInTx').mockRejectedValueOnce(new Error('no record'));
    expect((await mods.ChannelService.update(id, save, actor)).error?.message).toBe('no record');
    recording.mockRestore();
    expect(unwrap(await mods.ChannelService.getById(id))).toMatchObject({ revision: channel.revision, transformers: [{ steps: [{ script: step!.script }] }] });
    expect(await accepted(id)).toEqual([]);

    unwrap(await mods.ChannelService.update(id, save, actor));
    expect(unwrap(await mods.ChannelService.getById(id)).transformers[0]!.steps[0]!.key).toBe(step!.key);
    expect(await accepted(id)).toMatchObject([{ userId: actor.userId, script: 'Source transformer step "Map"', revision: channel.revision + 1 }]);
    unwrap(await mods.ChannelService.setEnabled(id, true));

    expect(await importXml(file, 'OVERWRITE')).toMatchObject({ updated: 1, errors: [] });
    const again = unwrap(await mods.ChannelService.getById(id));
    expect(again.enabled).toBe(true);
    expect(again.transformers[0]!.steps[0]!.script).toBe(mine);

    const changed = await importXml(file.replace('&apos;b&apos;', '&apos;c&apos;'), 'OVERWRITE');
    expect(changed.errors).toEqual([expect.stringContaining('scripts of it are drafts')]);
  });

  it('records it when an export of the channel brings the accepted script', async () => {
    const id = randomUUID();
    await importXml(channelXml(id, 'Carried', CHANNEL_READER + JS_STEP), 'SKIP');
    const entry = unwrap(await ChannelExportService.exportChannel(id)).channels[0]!;
    expect(isOpenMirthDraft(entry.transformers[0]!.steps[0]!.script!)).toBe(true);
    const transformers = entry.transformers.map((t) => ({ ...t, steps: t.steps.map((s) => ({ ...s, script: acceptMirthDraft(s.script!) })) }));
    unwrap(await ChannelImportService.importChannels([{ ...entry, transformers }], 'OVERWRITE', actor));
    expect(await accepted(id)).toMatchObject([{ userId: actor.userId, revision: 2 }]);
    expect(await kept(id)).toEqual([1, 2]);
  });

  it('records it for a destination that has another number in the file than here', async () => {
    const id = randomUUID();
    await importXml(channelXml(id, 'Renumbered', CHANNEL_READER, channelWriter(1, randomUUID())), 'SKIP');
    const entry = unwrap(await ChannelExportService.exportChannel(id)).channels[0]!;
    const withResponse = (metaDataId: number, responseTransformer: string): typeof entry => ({ ...entry, destinations: entry.destinations.map((d) => ({ ...d, metaDataId, responseTransformer })) });
    const draft = mirthDraftText({ script: "$c('a', 'b');", notes: [], original: "channelMap.put('a', 'b');" });
    unwrap(await ChannelImportService.importChannels([withResponse(1, draft)], 'OVERWRITE', actor));
    expect(await accepted(id)).toEqual([]);

    expect(unwrap(await ChannelImportService.importChannels([withResponse(5, "$c('a', 'b');")], 'OVERWRITE', actor))).toMatchObject({ updated: 1, errors: [] });

    expect(unwrap(await mods.ChannelService.getById(id)).destinations).toMatchObject([{ metaDataId: 1 }]);
    expect(await accepted(id)).toMatchObject([{ userId: actor.userId, revision: 3 }]);
  });
});
