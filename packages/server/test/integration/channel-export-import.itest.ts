import { beforeAll, afterAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { channelExportSchema, channelTestCaseSchema, createChannelSchema, updateChannelSchema, type ChannelExportEntry, type CreateChannelInput } from '@galvanigraph/core-models';
import { getTableColumns } from 'drizzle-orm';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';
import { EXPORTED_TABLES, type ExportedTable, type ExportedTableName } from '../exported-tables.js';

describeIntegration('Channel export and import (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let exportMod: typeof import('../../src/services/channel-export.service.js');
  let importMod: typeof import('../../src/services/channel-import.service.js');
  const created: string[] = [];

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    exportMod = await import('../../src/services/channel-export.service.js');
    importMod = await import('../../src/services/channel-import.service.js');
  });

  afterAll(async () => {
    for (const id of created) await deleteTestChannel(mods, id);
    await mods?.pool.end();
  });

  it('attaches destination filters and transformers to the imported destination', async () => {
    const { ChannelService } = mods;
    const name = `itest-export-${randomUUID()}`;
    const source = unwrap(await ChannelService.create(createChannelSchema.parse({
      name,
      enabled: false,
      inboundDataType: 'HL7V2',
      outboundDataType: 'HL7V2',
      sourceConnectorType: 'JAVASCRIPT',
      sourceConnectorProperties: {},
      responseMode: 'AUTO_AFTER_DESTINATIONS',
      destinations: [
        { name: 'First', connectorType: 'JAVASCRIPT', properties: { script: 'return;' } },
        { name: 'Second', connectorType: 'JAVASCRIPT', properties: { script: 'return;' } },
      ],
      filters: [{ metaDataId: 2, rules: [{ name: 'Second only', type: 'JAVASCRIPT', operator: 'AND', script: 'return true;' }] }],
      transformers: [{ metaDataId: 2, inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{ name: 'Stamp', type: 'JAVASCRIPT', script: 'msg = msg;' }] }],
    }), actor));
    created.push(source.id);

    const exported = unwrap(await exportMod.ChannelExportService.exportChannel(source.id));
    const entry = exported.channels[0]!;
    const copyId = randomUUID();
    created.push(copyId);
    const result = unwrap(await importMod.ChannelImportService.importChannels(
      [{ ...entry, id: copyId, name: `${name}-copy` }], 'CREATE_NEW', actor,
    ));
    expect(result.errors).toEqual([]);

    await expectAttachedToSecond(copyId);

    const again = unwrap(await importMod.ChannelImportService.importChannels(
      [{ ...entry, id: copyId, name: `${name}-copy` }], 'OVERWRITE', actor,
    ));
    expect(again.errors).toEqual([]);
    await expectAttachedToSecond(copyId);
  });

  const rawChannel = (name: string): ReturnType<typeof createChannelSchema.parse> => createChannelSchema.parse({
    name, enabled: false, inboundDataType: 'RAW', outboundDataType: 'RAW',
    sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: {}, responseMode: 'NONE',
  });

  async function channelRows(column: 'id' | 'name', value: string): Promise<number> {
    const { db, sql } = mods;
    const result = await db.execute(sql`SELECT count(*)::int AS n FROM channels WHERE ${sql.identifier(column)} = ${value}`);
    return (result.rows[0] as { n: number }).n;
  }

  const REFUSED_MARKER = 'itest: partitions refused';

  async function withPartitionsRefused(body: () => Promise<void>): Promise<void> {
    const { db, sql } = mods;
    const def = await db.execute(sql`SELECT pg_get_functiondef('public.create_channel_partitions(uuid)'::regprocedure) AS def`);
    const original = (def.rows[0] as { def: string }).def;
    // A run that crashed before its `finally` would leave the stub in place;
    // never "restore" that as if it were the real function.
    expect(original).toContain('SECURITY DEFINER');
    expect(original).not.toContain(REFUSED_MARKER);
    await db.execute(sql.raw(
      `CREATE OR REPLACE FUNCTION public.create_channel_partitions(p_channel_id uuid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${REFUSED_MARKER}'; END; $$`,
    ));
    try {
      await body();
    } finally {
      await db.execute(sql.raw(original));
    }
  }

  it('creates, clones and imports channels with their own partitions (#260)', async () => {
    const { ChannelService, PartitionManagerService } = mods;
    const name = `itest-partitions-${randomUUID()}`;
    const source = unwrap(await ChannelService.create(rawChannel(name), actor));
    created.push(source.id);
    expect(unwrap(await PartitionManagerService.partitionExists(source.id))).toBe(true);

    const clone = unwrap(await ChannelService.clone(source.id, `${name}-clone`, actor));
    created.push(clone.id);
    expect(unwrap(await PartitionManagerService.partitionExists(clone.id))).toBe(true);

    const entry = unwrap(await exportMod.ChannelExportService.exportChannel(source.id)).channels[0]!;
    const copyId = randomUUID();
    created.push(copyId);
    const result = unwrap(await importMod.ChannelImportService.importChannels([{ ...entry, id: copyId, name: `${name}-copy` }], 'CREATE_NEW', actor));
    expect(result.errors).toEqual([]);
    expect(unwrap(await PartitionManagerService.partitionExists(copyId))).toBe(true);
  });

  it('leaves no channel row when the partitions cannot be created (#260)', async () => {
    const { ChannelService } = mods;
    const name = `itest-refused-${randomUUID()}`;
    const source = unwrap(await ChannelService.create(rawChannel(name), actor));
    created.push(source.id);
    const entry = unwrap(await exportMod.ChannelExportService.exportChannel(source.id)).channels[0]!;
    const copyId = randomUUID();

    await withPartitionsRefused(async () => {
      const refused = await ChannelService.create(rawChannel(`${name}-new`), actor);
      expect(refused.ok).toBe(false);
      expect(refused.error?.message).toMatch(new RegExp(`^Channel "${name}-new" was not created: its message partitions could not be created: Failed query \\([^()]*\\)$`));
      expect(await channelRows('name', `${name}-new`)).toBe(0);

      const cloned = await ChannelService.clone(source.id, `${name}-clone`, actor);
      expect(cloned.ok).toBe(false);
      expect(await channelRows('name', `${name}-clone`)).toBe(0);

      const imported = unwrap(await importMod.ChannelImportService.importChannels([{ ...entry, id: copyId, name: `${name}-copy` }], 'CREATE_NEW', actor));
      expect(imported.created).toBe(0);
      expect(imported.errors).toEqual([expect.stringMatching(new RegExp(`^Error importing "${name}-copy": its message partitions could not be created, so it was not imported: Failed query \\([^()]*\\)$`))]);
      expect(await channelRows('id', copyId)).toBe(0);
    });

    const after = unwrap(await ChannelService.create(rawChannel(`${name}-after`), actor));
    created.push(after.id);
    expect(unwrap(await mods.PartitionManagerService.partitionExists(after.id))).toBe(true);
  });

  it('keeps every script language and the response transformer through save, export and import', async () => {
    const { ChannelService } = mods;
    const name = `itest-languages-${randomUUID()}`;
    const source = unwrap(await ChannelService.create(createChannelSchema.parse({
      name,
      enabled: false,
      inboundDataType: 'HL7V2',
      outboundDataType: 'HL7V2',
      sourceConnectorType: 'JAVASCRIPT',
      sourceConnectorProperties: {},
      responseMode: 'AUTO_AFTER_DESTINATIONS',
      scripts: { preprocessor: 'return rawData;', languages: { preprocessor: 'TYPESCRIPT' } },
      destinations: [{
        name: 'To EHR', connectorType: 'JAVASCRIPT', properties: { script: 'return;' },
        responseTransformer: 'return msg;', responseTransformerLanguage: 'TYPESCRIPT',
      }],
      filters: [{ rules: [{ name: 'TS rule', type: 'JAVASCRIPT', operator: 'AND', script: 'return true;', language: 'TYPESCRIPT' }] }],
      transformers: [{ inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', steps: [{ name: 'JS step', type: 'JAVASCRIPT', script: 'msg = msg;' }] }],
    }), actor));
    created.push(source.id);

    const expectLanguages = async (id: string): Promise<void> => {
      const detail = unwrap(await ChannelService.getById(id));
      expect(detail.scripts.find((s) => s.scriptType === 'PREPROCESSOR')?.language).toBe('TYPESCRIPT');
      expect(detail.scripts.find((s) => s.scriptType === 'DEPLOY')?.language).toBe('JAVASCRIPT');
      expect(detail.filters[0]?.rules[0]?.language).toBe('TYPESCRIPT');
      // A step sent without a language is stored as JavaScript, how it was written.
      expect(detail.transformers[0]?.steps[0]?.language).toBe('JAVASCRIPT');
      expect(detail.destinations[0]?.responseTransformer).toBe('return msg;');
      expect(detail.destinations[0]?.responseTransformerLanguage).toBe('TYPESCRIPT');
    };
    await expectLanguages(source.id);

    const exported = unwrap(await exportMod.ChannelExportService.exportChannel(source.id));
    const copyId = randomUUID();
    created.push(copyId);
    const result = unwrap(await importMod.ChannelImportService.importChannels(
      [{ ...exported.channels[0]!, id: copyId, name: `${name}-copy` }], 'CREATE_NEW', actor,
    ));
    expect(result.errors).toEqual([]);
    await expectLanguages(copyId);
  });

  it('updates a channel script language, and an update without languages keeps the stored ones', async () => {
    const { ChannelService } = mods;
    const created1 = unwrap(await ChannelService.create(createChannelSchema.parse({
      name: `itest-lang-update-${randomUUID()}`, enabled: false, inboundDataType: 'RAW', outboundDataType: 'RAW',
      sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: {}, responseMode: 'NONE',
    }), actor));
    created.push(created1.id);
    const before = unwrap(await ChannelService.getById(created1.id));

    const updated = unwrap(await ChannelService.update(created1.id, updateChannelSchema.parse({
      revision: before.revision,
      scripts: { deploy: 'logger.info("up");', languages: { deploy: 'TYPESCRIPT' } },
    })));
    const afterTs = unwrap(await ChannelService.getById(created1.id));
    expect(afterTs.scripts.find((s) => s.scriptType === 'DEPLOY')).toMatchObject({ script: 'logger.info("up");', language: 'TYPESCRIPT' });

    // A language the request leaves out keeps the stored one, so the script stays type-checked (D-294).
    const kept = unwrap(await ChannelService.update(created1.id, updateChannelSchema.parse({
      revision: updated.revision, scripts: { deploy: 'logger.info("still ts");' },
    })));
    const afterKept = unwrap(await ChannelService.getById(created1.id));
    expect(afterKept.scripts.find((s) => s.scriptType === 'DEPLOY')).toMatchObject({ script: 'logger.info("still ts");', language: 'TYPESCRIPT' });

    unwrap(await ChannelService.update(created1.id, updateChannelSchema.parse({
      revision: kept.revision, scripts: { deploy: 'logger.info("js");', languages: { deploy: 'JAVASCRIPT' } },
    })));
    const afterJs = unwrap(await ChannelService.getById(created1.id));
    expect(afterJs.scripts.find((s) => s.scriptType === 'DEPLOY')?.language).toBe('JAVASCRIPT');
  });

  type Row = Readonly<Record<string, unknown>>;
  type StoredTables = Readonly<Record<ExportedTableName, readonly Row[]>>;

  /** The channel's rows in every exported table; it has one filter and one transformer. A connector is named by its metaDataId. */
  async function storedTables(id: string): Promise<StoredTables> {
    const { db, eq, schema: s } = mods;
    const destinations = await db.select().from(s.channelConnectors).where(eq(s.channelConnectors.channelId, id)).orderBy(s.channelConnectors.metaDataId);
    const named = <T extends { readonly connectorId: string | null }>(row: T): Row =>
      ({ ...row, connectorId: destinations.find((d) => d.id === row.connectorId)?.metaDataId ?? null });
    const filters = await db.select().from(s.channelFilters).where(eq(s.channelFilters.channelId, id));
    const transformers = await db.select().from(s.channelTransformers).where(eq(s.channelTransformers.channelId, id));
    expect([filters.length, transformers.length]).toEqual([1, 1]);
    return {
      channels: await db.select().from(s.channels).where(eq(s.channels.id, id)),
      channelConnectors: destinations,
      channelScripts: await db.select().from(s.channelScripts).where(eq(s.channelScripts.channelId, id)).orderBy(s.channelScripts.scriptType),
      channelMetadataColumns: await db.select().from(s.channelMetadataColumns).where(eq(s.channelMetadataColumns.channelId, id)).orderBy(s.channelMetadataColumns.name),
      channelFilters: filters.map(named),
      filterRules: await db.select().from(s.filterRules).where(eq(s.filterRules.filterId, filters[0]!.id)).orderBy(s.filterRules.sequenceNumber),
      channelTransformers: transformers.map(named),
      channelTestCases: await db.select().from(s.channelTestCases).where(eq(s.channelTestCases.channelId, id)),
      transformerSteps: await db.select().from(s.transformerSteps).where(eq(s.transformerSteps.transformerId, transformers[0]!.id)).orderBy(s.transformerSteps.sequenceNumber),
    };
  }

  // Exported, but an import gives the channel its own. (An import keeps the stored enabled flag too, #225.)
  const OWN_ON_IMPORT: readonly string[] = ['id', 'revision'];
  // The exported channel is still here, so its destinations have their ids (destination-numbers.itest.ts has the rest).
  const TAKEN_HERE: readonly string[] = ['id'];

  /** What a file carries: every column but those with a reason not to be in it. */
  function carried(stored: StoredTables, ownChannelColumns: readonly string[] = OWN_ON_IMPORT): StoredTables {
    const tables: Partial<Record<ExportedTableName, readonly Row[]>> = {};
    for (const [name, { notExported }] of Object.entries<ExportedTable>(EXPORTED_TABLES)) {
      const own = [...Object.keys(notExported), ...(name === 'channels' ? ownChannelColumns : []), ...(name === 'channelConnectors' ? TAKEN_HERE : [])];
      tables[name as ExportedTableName] = stored[name as ExportedTableName]
        .map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => !own.includes(column))));
    }
    return tables as StoredTables;
  }

  /** Columns left at the table's default, which would come back without being exported or imported. */
  function leftAtDefault(stored: StoredTables): readonly string[] {
    return Object.entries<ExportedTable>(EXPORTED_TABLES).flatMap(([name, { table }]) => {
      const columns = getTableColumns(table);
      return carried(stored)[name as ExportedTableName].flatMap((row) => Object.entries(row)
        .filter(([column, value]) => JSON.stringify(value) === JSON.stringify(columns[column]?.default ?? null))
        .map(([column]) => `${name}.${column}`));
    });
  }

  /** The channel as the exported file holds it. */
  async function exportedEntry(id: string): Promise<ChannelExportEntry> {
    const exported = unwrap(await exportMod.ChannelExportService.exportChannel(id));
    return channelExportSchema.parse(JSON.parse(JSON.stringify(exported))).channels[0]!;
  }

  /** A channel with something other than the default in every column a file carries. */
  async function createFullChannel(name: string): Promise<string> {
    const { ChannelService, db, eq, schema: s } = mods;
    const { id } = unwrap(await ChannelService.create(rawChannel(name), actor));
    created.push(id);
    await db.update(s.channels).set({
      name: `${name}-full`, description: 'every column set', enabled: true, inboundDataType: 'XML', outboundDataType: 'JSON',
      initialState: 'PAUSED', messageStorageMode: 'RAW', encryptData: true, removeContentOnCompletion: true,
      removeAttachmentsOnCompletion: true, pruningEnabled: true, pruningMaxAgeDays: 12, pruningArchiveEnabled: true,
      scriptTimeoutSeconds: 240, sourceConnectorType: 'TCP_MLLP', sourceConnectorProperties: { port: 6661 },
      responseMode: 'DESTINATION', responseConnectorName: 'To EHR', nextMetaDataId: 12,
    }).where(eq(s.channels.id, id));
    const [destination] = await db.insert(s.channelConnectors).values({
      channelId: id, metaDataId: 7, position: 1, name: 'To EHR', enabled: false, connectorType: 'CHANNEL', properties: { targetChannelId: id },
      responseTransformer: 'return msg;', responseTransformerLanguage: 'TYPESCRIPT', queueMode: 'ALWAYS', retryCount: 3,
      retryIntervalMs: 500, rotateQueue: true, queueThreadCount: 4, waitForPrevious: true,
    }).returning();
    const connectorId = destination!.id;
    await db.update(s.channelScripts).set({ script: 'return 1;', language: 'TYPESCRIPT' }).where(eq(s.channelScripts.channelId, id));
    await db.insert(s.channelMetadataColumns).values({ channelId: id, name: 'MRN', dataType: 'STRING', mappingExpression: 'msg.mrn' });
    const [filter] = await db.insert(s.channelFilters).values({ channelId: id, connectorId }).returning();
    await db.insert(s.filterRules).values(['first', 'second'].map((rule, sequenceNumber) => ({
      filterId: filter!.id, sequenceNumber, enabled: false, operator: 'OR', type: 'RULE_BUILDER', name: rule, script: 'return true;',
      language: 'TYPESCRIPT', field: 'MSH.9', condition: 'EQUALS', values: [rule],
    })));
    const [transformer] = await db.insert(s.channelTransformers).values({
      channelId: id, connectorId, inboundDataType: 'XML', outboundDataType: 'JSON', inboundProperties: { in: 1 },
      outboundProperties: { out: 2 }, inboundTemplate: '<in/>', outboundTemplate: '{}',
    }).returning();
    await db.insert(s.transformerSteps).values(['first', 'second'].map((step, sequenceNumber) => ({
      transformerId: transformer!.id, sequenceNumber, enabled: false, name: step, type: 'MAPPER', script: 'msg = msg;',
      language: 'TYPESCRIPT', sourceField: 'PID.3', targetField: 'mrn', defaultValue: 'none', targetMap: 'CONNECTOR', replacements: [{ pattern: '-', replacement: '' }],
    })));
    await db.insert(s.channelTestCases).values({
      channelId: id, name: 'Admit', description: 'every admit', expected: { destinations: [{ metaDataId: 7, content: 'a' }] },
      case: channelTestCaseSchema.parse({ input: 'a', time: '2026-12-24T08:30:00Z', answers: [{ metaDataId: 7, status: 'SENT' }] }),
    });
    return id;
  }

  it('brings every exported column of every table back, in a new channel and over an existing one (#334)', async () => {
    const name = `itest-columns-${randomUUID()}`;
    const full = await storedTables(await createFullChannel(name));
    expect(leftAtDefault(full)).toEqual([]);
    const target = unwrap(await mods.ChannelService.create(rawChannel(`${name}-target`), actor));
    created.push(target.id);
    const entry = await exportedEntry(full.channels[0]!['id'] as string);

    const copyId = randomUUID();
    created.push(copyId);
    expect(unwrap(await importMod.ChannelImportService.importChannels([{ ...entry, id: copyId }], 'SKIP', actor))).toMatchObject({ created: 1, errors: [] });
    expect(carried(await storedTables(copyId))).toEqual(carried(full));

    expect(unwrap(await importMod.ChannelImportService.importChannels([{ ...entry, id: target.id }], 'OVERWRITE', actor))).toMatchObject({ updated: 1, errors: [] });
    const ownOver = [...OWN_ON_IMPORT, 'enabled'];
    expect(carried(await storedTables(target.id), ownOver)).toEqual(carried(full, ownOver));
  });

  it('keeps the key of a rule and of a step through a save, and gives a new one a key of its own', async () => {
    const { ChannelService } = mods;
    const rule = { name: '', type: 'JAVASCRIPT', script: 'return true;', language: 'JAVASCRIPT' };
    const step = { name: '', type: 'JAVASCRIPT', script: 'msg = msg;', language: 'JAVASCRIPT' };
    const parts = (rules: readonly object[], steps: readonly object[]): Pick<CreateChannelInput, 'filters' | 'transformers'> =>
      createChannelSchema.pick({ filters: true, transformers: true })
        .parse({ filters: [{ rules }], transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps }] });
    const { id } = unwrap(await ChannelService.create({ ...rawChannel(`itest-keys-${randomUUID()}`), ...parts([rule], [step]) }, actor));
    created.push(id);
    const before = unwrap(await ChannelService.getById(id));
    const ruleKey = before.filters[0]!.rules[0]!.key;
    const stepKey = before.transformers[0]!.steps[0]!.key;
    expect([ruleKey, stepKey]).toEqual([expect.stringMatching(/^[0-9a-f]{8}$/), expect.stringMatching(/^[0-9a-f]{8}$/)]);

    const after = unwrap(await ChannelService.update(id, updateChannelSchema.parse({
      revision: before.revision, ...parts([rule, { ...rule, key: ruleKey }], [step, { ...step, key: stepKey }]),
    })));
    const ruleKeys = after.filters[0]!.rules.map((r) => r.key);
    const stepKeys = after.transformers[0]!.steps.map((s) => s.key);
    expect([ruleKeys[1], stepKeys[1]]).toEqual([ruleKey, stepKey]);
    expect(new Set([...ruleKeys, ...stepKeys]).size).toBe(4);
  });

  it('takes the script timeout from the file, or without one keeps the stored value or the 30 s default (#334)', async () => {
    const id = randomUUID();
    created.push(id);
    const { scriptTimeoutSeconds: _older, ...olderFile } = { ...await exportedEntryOf(`itest-timeout-${id}`), id };
    const stored = async (): Promise<number> => unwrap(await mods.ChannelService.getById(id)).scriptTimeoutSeconds;
    const importOne = async (entry: ChannelExportEntry): Promise<void> => {
      expect(unwrap(await importMod.ChannelImportService.importChannels([entry], 'OVERWRITE', actor)).errors).toEqual([]);
    };

    await importOne(olderFile);
    expect(await stored()).toBe(30);
    await importOne({ ...olderFile, scriptTimeoutSeconds: 120 });
    expect(await stored()).toBe(120);
    await importOne(olderFile);
    expect(await stored()).toBe(120);

    const freshId = randomUUID();
    created.push(freshId);
    await importOne({ ...olderFile, id: freshId, scriptTimeoutSeconds: 45 });
    expect(unwrap(await mods.ChannelService.getById(freshId)).scriptTimeoutSeconds).toBe(45);
  });

  async function exportedEntryOf(name: string): Promise<ChannelExportEntry> {
    const channel = unwrap(await mods.ChannelService.create(rawChannel(name), actor));
    created.push(channel.id);
    return exportedEntry(channel.id);
  }

  it('refuses a destination filter named only by another server\'s connector id', async () => {
    const id = randomUUID();
    created.push(id);
    const result = unwrap(await importMod.ChannelImportService.importChannels([{
      id, name: `itest-orphan-${id}`, description: null, enabled: false, revision: 1,
      inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType: 'JAVASCRIPT', sourceConnectorProperties: {},
      responseMode: 'NONE', responseConnectorName: null, initialState: 'STOPPED', messageStorageMode: 'DEVELOPMENT',
      encryptData: false, removeContentOnCompletion: false, removeAttachmentsOnCompletion: false,
      pruningEnabled: false, pruningMaxAgeDays: null, pruningArchiveEnabled: false, scripts: [],
      destinations: [{ metaDataId: 1, name: 'Only', enabled: true, connectorType: 'JAVASCRIPT', properties: {}, queueMode: 'NEVER', retryCount: 0, retryIntervalMs: 10000, rotateQueue: false, queueThreadCount: 1, waitForPrevious: false }],
      metadataColumns: [],
      filters: [{ connectorId: randomUUID(), rules: [] }],
      transformers: [],
    }], 'CREATE_NEW', actor));
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('export the channel again');
    expect((await mods.ChannelService.getById(id)).ok).toBe(false);
  });

  async function expectAttachedToSecond(channelId: string): Promise<void> {
    const copy = unwrap(await mods.ChannelService.getById(channelId));
    const second = copy.destinations.find((d) => d.name === 'Second');
    expect(second).toBeDefined();
    expect(copy.transformers.find((t) => t.connectorId === second!.id)?.steps[0]?.name).toBe('Stamp');
    expect(copy.filters.find((f) => f.connectorId === second!.id)?.rules[0]?.name).toBe('Second only');
  }
});
