// A Mirth Database Reader marks its rows here as it did there, once it is imported and runs (#725, #775, D-516).

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const TABLE = 'itest_mirth_reader_rows';

describeIntegration('A Database Reader imported from Mirth (real Postgres, real scripts)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let importer: typeof import('../../src/services/mirth-import.service.js').MirthImportService;
  let engineMod: typeof import('../../src/engine.js');
  let channelId: string | null = null;

  beforeAll(async () => {
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    ({ DeploymentService: deployment } = await import('../../src/services/deployment.service.js'));
    ({ MirthImportService: importer } = await import('../../src/services/mirth-import.service.js'));
    engineMod = await import('../../src/engine.js');
  });

  beforeEach(async () => {
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
    await mods.pool.query(`CREATE TABLE ${TABLE} (id int PRIMARY KEY, name text NOT NULL, note text)`);
    await mods.pool.query(`INSERT INTO ${TABLE} (id, name) VALUES (1, 'taken'), (2, 'filtered')`);
  });

  afterEach(async () => {
    if (channelId !== null) {
      await deployment.stop(channelId, actor);
      await deployment.undeploy(channelId, actor);
      await deleteTestChannel(mods, channelId);
      channelId = null;
    }
    await mods.pool.query(`DROP TABLE IF EXISTS ${TABLE}`);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await mods?.pool.query('DELETE FROM users WHERE id = $1::uuid', [actor?.userId]);
    await mods?.pool.end();
  });

  const script = (kind: string, tag: string, code: string): string =>
    `<elements><com.mirth.connect.plugins.${kind} version="4.5.0"><name>s</name><sequenceNumber>0</sequenceNumber><enabled>true</enabled><${tag}>NONE</${tag}><script>${code}</script></com.mirth.connect.plugins.${kind}></elements>`;

  function channelXml(name: string, update: string, updateMode: '2' | '3'): string {
    const url = new URL(process.env['DATABASE_URL'] ?? '');
    const types = '<inboundDataType>JSON</inboundDataType><outboundDataType>JSON</outboundDataType>';
    return `<channel version="4.5.0"><id>${randomUUID()}</id><name>${name}</name><revision>1</revision>
      <sourceConnector version="4.5.0"><metaDataId>0</metaDataId><name>sourceConnector</name>
        <properties class="com.mirth.connect.connectors.jdbc.DatabaseReceiverProperties" version="4.5.0">
          <pollConnectorProperties version="4.5.0"><pollingType>INTERVAL</pollingType><pollOnStart>false</pollOnStart><pollingFrequency>100</pollingFrequency></pollConnectorProperties>
          <sourceConnectorProperties version="4.5.0"><responseVariable>None</responseVariable><respondAfterProcessing>true</respondAfterProcessing></sourceConnectorProperties>
          <driver>org.postgresql.Driver</driver><url>jdbc:postgresql://${url.host}${url.pathname}?sslmode=disable</url>
          <username>${decodeURIComponent(url.username)}</username><password>${decodeURIComponent(url.password)}</password>
          <select>SELECT id AS "ID", name FROM ${TABLE} WHERE note IS NULL ORDER BY id</select><update>${update}</update><updateMode>${updateMode}</updateMode><useScript>false</useScript>
        </properties>
        <transformer version="4.5.0">${script('javascriptstep.JavaScriptStep', 'operator', "$c('note', 'done');")}${types}</transformer>
        <filter version="4.5.0">${script('javascriptrule.JavaScriptRule', 'operator', "$c('note', 'not ours'); return msg.name !== 'filtered';")}</filter>
        <transportName>Database Reader</transportName><enabled>true</enabled></sourceConnector>
      <destinationConnectors/><properties version="4.5.0"><initialState>STARTED</initialState></properties></channel>`;
  }

  async function run(update: string, updateMode: '2' | '3' = '3'): Promise<readonly string[]> {
    const name = `itest-725-${randomUUID()}`;
    const { convertResult, importResult } = unwrap(await importer.importFromXml(channelXml(name, update, updateMode), { collisionMode: 'SKIP', dryRun: false }, actor));
    expect(importResult).toMatchObject({ created: 1, errors: [] });
    channelId = (await mods.pool.query<{ id: string }>('SELECT id FROM channels WHERE name = $1', [name])).rows[0]!.id;
    unwrap(await deployment.deploy(channelId, actor));
    if (engineMod.getEngine().getRuntime(channelId)!.runtime.getState() !== 'STARTED') unwrap(await deployment.start(channelId, actor));
    return convertResult.warnings;
  }

  const notes = async (): Promise<unknown> => (await mods.pool.query(`SELECT id, note FROM ${TABLE} ORDER BY id`)).rows;
  const received = async (): Promise<unknown> => (await mods.pool.query('SELECT count(*)::int AS n FROM messages WHERE channel_id = $1', [channelId])).rows[0]?.n;

  it('marks them by a column in another case, and with what a script set for the message, a filtered one too', async () => {
    const warnings = await run(`UPDATE ${TABLE} SET note = \${note} WHERE id = \${id}`);

    expect(warnings.filter((w) => w.includes('${note}'))).toHaveLength(1);
    await vi.waitFor(async () => { expect(await notes()).toEqual([{ id: 1, note: 'done' }, { id: 2, note: 'not ours' }]); }, WAIT);
    expect(await received()).toBe(2);
  });

  it('sends every row before a statement that runs once per poll marks them all, more rows than one batch has too (#775)', async () => {
    await mods.pool.query(`INSERT INTO ${TABLE} (id, name) SELECT n, 'row ' || n FROM generate_series(3, 1500) AS n`);

    await run(`UPDATE ${TABLE} SET note = 'read' WHERE note IS NULL`, '2');

    await vi.waitFor(async () => {
      expect((await mods.pool.query(`SELECT count(*)::int AS n FROM ${TABLE} WHERE note IS NULL`)).rows).toEqual([{ n: 0 }]);
    }, WAIT);
    expect(await received()).toBe(1500);
  });
});
