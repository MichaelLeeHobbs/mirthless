// Migration 0036: the fields of a Mapper step, in the channel tables and in what a restart deploys (#800).

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeIntegration } from './_setup.js';
import { migratedFrom, type MigrationDb } from './_migration-db.js';

const LAST_BEFORE = 35;

describeIntegration('steps stored before a Mapper step ran (real Postgres)', () => {
  const channelId = randomUUID();
  const step = (name: string): Record<string, unknown> => ({ name, type: 'JAVASCRIPT', script: `log('${name}');`, sourceField: null, mapping: null });
  let migrated: MigrationDb;

  beforeAll(async () => {
    migrated = await migratedFrom(LAST_BEFORE, async (client) => {
      await client.query(`INSERT INTO channels (id, name, inbound_data_type, outbound_data_type, source_connector_type, source_connector_properties) VALUES ($1, 'Old', 'RAW', 'RAW', 'CHANNEL', '{}')`, [channelId]);
      const { rows } = await client.query<{ id: string }>(`INSERT INTO channel_transformers (channel_id, inbound_data_type, outbound_data_type, inbound_properties, outbound_properties) VALUES ($1, 'RAW', 'RAW', '{}', '{}') RETURNING id`, [channelId]);
      await client.query(`INSERT INTO transformer_steps (transformer_id, sequence_number, type, source_field, target_field, mapping) VALUES ($1, 0, 'MAPPER', 'PID.3.1', 'mrn', 'COPY')`, [rows[0]!.id]);
      const channel = { name: 'Old', transformers: [{ metaDataId: null, steps: [step('b'), step('a')] }, { metaDataId: 1, steps: [] }, { steps: 'none' }, null] };
      await client.query(`INSERT INTO channel_deployments (channel_id, channel_revision, format, channel, code_templates, global_scripts) VALUES ($1, 1, 1, $2, '[]', '{}')`, [channelId, JSON.stringify(channel)]);
    });
  });

  afterAll(async () => {
    await migrated?.drop();
  });

  it('keep their settings and get the new ones, empty', async () => {
    const { rows } = await migrated.client.query('SELECT source_field, target_field, target_map, replacements FROM transformer_steps');
    expect(rows).toEqual([{ source_field: 'PID.3.1', target_field: 'mrn', target_map: null, replacements: null }]);
  });

  it('are the same in a deployment record, in their order', async () => {
    const { mapping: _dropped, ...kept } = step('b');
    const { rows } = await migrated.client.query<{ channel: unknown }>('SELECT channel FROM channel_deployments');
    expect(rows[0]?.channel).toEqual({
      name: 'Old',
      transformers: [
        { metaDataId: null, steps: [{ ...kept, targetMap: null, replacements: null }, { ...kept, name: 'a', script: "log('a');", targetMap: null, replacements: null }] },
        { metaDataId: 1, steps: [] }, { steps: 'none' }, null,
      ],
    });
  });
});
