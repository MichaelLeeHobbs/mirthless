// What becomes of a stored DICOM image once its messages are deleted, pruned or purged (#761, D-558, D-559).

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelExportSchema, createChannelSchema } from '@galvanigraph/core-models';
import { adminActor, deleteTestChannel, describeIntegration, loadServerModules, unwrap, type ServerModules, type TestActor } from './_setup.js';

const HOUR_MS = 3_600_000;
type Status = 'SENT' | 'QUEUED' | 'ERROR';

describeIntegration('The stored images of deleted messages (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let removal: typeof import('../../src/services/image-removal.service.js');
  let reprocess: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let deletedChannels: typeof import('../../src/services/deleted-channel.service.js').DeletedChannelService;
  let importer: typeof import('../../src/services/channel-import.service.js').ChannelImportService;
  let exporter: typeof import('../../src/services/channel-export.service.js').ChannelExportService;
  let root: string;
  let storageDir: string;
  const made: string[] = [];

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'itest-images-')));
    vi.stubEnv('FILE_CONNECTOR_ROOTS', root);
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    removal = await import('../../src/services/image-removal.service.js');
    ({ MessageReprocessService: reprocess } = await import('../../src/services/message-reprocess.service.js'));
    ({ DeletedChannelService: deletedChannels } = await import('../../src/services/deleted-channel.service.js'));
    ({ ChannelImportService: importer } = await import('../../src/services/channel-import.service.js'));
    ({ ChannelExportService: exporter } = await import('../../src/services/channel-export.service.js'));
  });

  beforeEach(async () => { storageDir = await fs.mkdtemp(path.join(root, 'store-')); });

  afterEach(async () => {
    for (const id of made.splice(0)) await deleteTestChannel(mods, id);
    await mods.pool.query('DELETE FROM configuration WHERE category = $1', ['itest-761']);
  });

  afterAll(async () => {
    await mods?.pool.query('DELETE FROM users WHERE id = $1', [actor.userId]);
    await mods?.pool.end();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function channel(source: { readonly type?: string; readonly properties?: Readonly<Record<string, unknown>> } = {}): Promise<string> {
    const { type = 'DICOM', properties = {} } = source;
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name: `itest-761-${randomUUID()}`, enabled: true, inboundDataType: 'RAW', outboundDataType: 'RAW', sourceConnectorType: type,
      sourceConnectorProperties: type === 'DICOM' ? { port: 11112, storageDir, ...properties } : {},
      destinations: [{ name: 'Partner', connectorType: 'JAVASCRIPT', properties: { script: "return 'ok';" } }],
    }), actor));
    made.push(id);
    return id;
  }

  async function message(channelId: string, correlationId: string, status: Status, ageDays = 0): Promise<number> {
    const { MessageService } = mods;
    const { messageId } = unwrap(await MessageService.createMessage(channelId, 'itest', correlationId));
    unwrap(await MessageService.createConnectorMessage(channelId, messageId, 0, 'Source', 'SENT'));
    unwrap(await MessageService.createConnectorMessage(channelId, messageId, 1, 'Partner', status));
    unwrap(await MessageService.markProcessed(channelId, messageId));
    await mods.pool.query(`UPDATE messages SET received_at = now() - make_interval(days => $3) WHERE channel_id = $1 AND id = $2`, [channelId, messageId, ageDays]);
    return messageId;
  }

  /** Written an hour ago, under the name a Listener of the channel gives it. */
  async function image(channelId: string, correlationId: string, { dir = storageDir, keep = false } = {}): Promise<string> {
    const file = path.join(dir, `1.2.3_${channelId.slice(0, 8)}${channelId.slice(-12)}_${correlationId}_${randomUUID().slice(0, 8)}${keep ? '_keep' : ''}.dcm`);
    await fs.writeFile(file, 'DICM');
    await fs.utimes(file, new Date(Date.now() - HOUR_MS), new Date(Date.now() - HOUR_MS));
    return file;
  }

  /** A channel with a message that failed, and its image. */
  async function failed(properties: Readonly<Record<string, unknown>> = {}): Promise<{ readonly id: string; readonly correlationId: string; readonly messageId: number; readonly file: string }> {
    const id = await channel({ properties });
    const correlationId = randomUUID();
    return { id, correlationId, messageId: await message(id, correlationId, 'ERROR'), file: await image(id, correlationId) };
  }

  const del = async (channelId: string, messageId: number): Promise<void> => { unwrap(await reprocess.deleteMessage(channelId, messageId, actor)); };
  const left = async (dir = storageDir): Promise<string[]> => (await fs.readdir(dir)).filter((name) => name.endsWith('.dcm')).map((name) => path.join(dir, name)).sort();
  const olderBy = async (interval: string): Promise<void> => {
    await mods.pool.query('UPDATE image_removals SET created_at = created_at - $2::interval, looked_at = looked_at - $2::interval, missing_since = missing_since - $2::interval WHERE channel_id = ANY($1::uuid[])', [made, interval]);
  };
  const rowsOf = async (channelId: string): Promise<number> => (await mods.pool.query('SELECT 1 FROM image_removals WHERE channel_id = $1', [channelId])).rowCount ?? 0;
  /** As the job finds it some minutes after the deletion. */
  const later = async (): Promise<void> => {
    await olderBy('2 minutes');
    unwrap(await removal.removeImagesOfDeleted());
  };
  const eventsOf = async (channelId: string): Promise<unknown[]> => (await mods.pool.query<{ event: unknown }>(
    `SELECT jsonb_build_object('level', level, 'outcome', outcome) || attributes AS event FROM events WHERE name = 'DICOM_IMAGES_REMOVED' AND channel_id = $1 ORDER BY id`, [channelId])).rows.map(({ event }) => event);

  describe('one message is deleted', () => {
    it('takes its images with it, and an event names the message', async () => {
      const { id, correlationId, messageId } = await failed();
      await image(id, correlationId);

      await del(id, messageId);
      await later();

      expect(await left()).toEqual([]);
      expect(await rowsOf(id)).toBe(0);
      await expect.poll(() => eventsOf(id)).toEqual([{ level: 'WARN', outcome: 'SUCCESS', images: 2, action: 'deleted', postAction: 'DELETE', messageIds: [messageId] }]);
    });

    it('leaves the image for a minute, so that a reprocess under way can store its own message', async () => {
      const { id, correlationId, messageId, file } = await failed();
      await del(id, messageId);

      unwrap(await removal.removeImagesOfDeleted());
      expect(await left()).toEqual([file]);

      await message(id, correlationId, 'QUEUED');
      await later();
      expect(await left()).toEqual([file]);
    });

    it('leaves the image of every message that is there, and one whose message was never stored', async () => {
      const { id, messageId } = await failed();
      const neverStored = await image(id, randomUUID());
      const another = randomUUID();
      await message(id, another, 'ERROR');
      const needed = await image(id, another);

      await del(id, messageId);
      await later();

      expect(await left()).toEqual([needed, neverStored].sort());
    });

    it('moves the image with postAction MOVE', async () => {
      const moveToDirectory = path.join(storageDir, 'done');
      const { id, messageId, file } = await failed({ postAction: 'MOVE', moveToDirectory });

      await del(id, messageId);
      await later();

      expect(await left()).toEqual([]);
      expect(await fs.readdir(moveToDirectory)).toEqual([path.basename(file)]);
      await expect.poll(() => eventsOf(id)).toEqual([expect.objectContaining({ images: 1, action: 'moved' })]);
    });

    it.each([
      ['with postAction NONE', { postAction: 'NONE' }, false],
      ['that came under NONE, whatever the setting is now', { postAction: 'DELETE' }, true],
    ])('leaves an image %s', async (_which, properties, keep) => {
      const id = await channel({ properties });
      const correlationId = randomUUID();
      const messageId = await message(id, correlationId, 'ERROR');
      const file = await image(id, correlationId, { keep });

      await del(id, messageId);
      await later();

      expect(await left()).toEqual([file]);
    });

    it('records nothing for a channel that has no DICOM Listener', async () => {
      const id = await channel({ type: 'CHANNEL' });

      await del(id, await message(id, randomUUID(), 'ERROR'));

      expect(await rowsOf(id)).toBe(0);
    });
  });

  describe('messages about the image in another channel', () => {
    it.each<[string, Status, boolean, boolean]>([
      ['DELETE', 'QUEUED', false, true],
      ['DELETE', 'ERROR', false, true],
      ['DELETE', 'SENT', true, true],
      ['WITH_MESSAGE', 'SENT', false, true],
    ])('with %s and one that is %s there', async (postAction, status, goesAtOnce, goesOnceGone) => {
      const { id, correlationId, messageId } = await failed({ postAction });
      const next = await channel({ type: 'CHANNEL' });
      const there = await message(next, correlationId, status);

      await del(id, messageId);
      await later();
      expect(await left()).toHaveLength(goesAtOnce ? 0 : 1);

      await del(next, there);
      await olderBy('25 hours');
      unwrap(await removal.removeImagesOfDeleted());
      expect(await left()).toHaveLength(goesOnceGone ? 0 : 1);
    });

    it('can be deleted first', async () => {
      const { id, correlationId, messageId } = await failed({ postAction: 'WITH_MESSAGE' });
      const next = await channel({ type: 'CHANNEL' });

      await del(next, await message(next, correlationId, 'ERROR'));
      await later();
      expect(await left()).toHaveLength(1);

      await del(id, messageId);
      await later();
      expect(await left()).toEqual([]);
    });
  });

  it('go when the pruner deletes the message, of a deleted channel too', async () => {
    const id = await channel({ properties: { postAction: 'WITH_MESSAGE' } });
    const [old, recent] = [randomUUID(), randomUUID()];
    await message(id, old, 'SENT', 40);
    await message(id, recent, 'SENT', 1);
    await image(id, old);
    const stays = await image(id, recent);
    unwrap(await mods.ChannelService.delete(id));

    unwrap(await mods.DataPrunerService.pruneChannel(id, 30));
    await later();

    expect(await left()).toEqual([stays]);
  });

  describe('a deleted channel is purged', () => {
    const purge = async (id: string): Promise<void> => {
      unwrap(await mods.ChannelService.delete(id));
      unwrap(await deletedChannels.purge(id, 'asked for', actor));
    };

    it('takes every image of the channel, one without a message and one of a waiting association too', async () => {
      const { id } = await failed();
      const waiting = randomUUID();
      await image(id, waiting);
      const list = path.join(storageDir, '.galvanigraph-pending', id, `assoc-${waiting}.jsonl`);
      await fs.mkdir(path.dirname(list), { recursive: true });
      await fs.writeFile(list, '');
      await fs.utimes(list, new Date(Date.now() - HOUR_MS), new Date(Date.now() - HOUR_MS));
      const theirs = await image(randomUUID(), randomUUID());

      await purge(id);
      await later();

      expect(await left()).toEqual([theirs]);
      expect(await fs.readdir(path.dirname(list))).toEqual([]);
      await expect.poll(() => eventsOf(id)).toEqual([expect.objectContaining({ images: 2, purge: true, waitingAssociations: 1 })]);
    });

    it('says so when there was no image, once', async () => {
      const { id, file } = await failed();
      await fs.rm(file);

      await purge(id);
      await later();
      await olderBy('25 hours');
      unwrap(await removal.removeImagesOfDeleted());

      await expect.poll(() => eventsOf(id)).toEqual([expect.objectContaining({ images: 0, purge: true, outcome: 'SUCCESS' })]);
    });

    it('takes no image that comes after it', async () => {
      const { id } = await failed();
      await purge(id);
      const after = await image(id, randomUUID());
      await olderBy('2 minutes');
      await fs.utimes(after, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
      unwrap(await removal.removeImagesOfDeleted());

      expect(await left()).toEqual([after]);
    });

    it('takes no image any more once the channel is brought back, which the import says', async () => {
      const { id, file } = await failed();
      const entry = channelExportSchema.parse(JSON.parse(JSON.stringify(unwrap(await exporter.exportChannel(id))))).channels[0]!;
      await purge(id);
      expect(await rowsOf(id)).toBe(1);

      expect(unwrap(await importer.importChannels([entry], 'OVERWRITE', actor, {}))).toMatchObject({
        errors: [], notices: [expect.stringContaining('were not all removed yet, and now stay in its storage folder')],
      });
      await later();

      expect(await rowsOf(id)).toBe(0);
      expect(await left()).toEqual([file]);
    });
  });

  describe('a run that does not get to its end', () => {
    it('removes nothing when it cannot say so first', async () => {
      const { id, messageId, file } = await failed();
      await del(id, messageId);
      await olderBy('2 minutes');
      await mods.pool.query(`ALTER TABLE image_removals ADD CONSTRAINT itest_761 CHECK (NOT removing)`);
      try {
        unwrap(await removal.removeImagesOfDeleted());
      } finally {
        await mods.pool.query('ALTER TABLE image_removals DROP CONSTRAINT itest_761');
      }

      expect(await left()).toEqual([file]);
      expect(await rowsOf(id)).toBe(1);
    });

    it.each([['all', 0], ['some', 1]])('is told by the next one when it had removed %s of the images', async (_which, images) => {
      const { id, correlationId, messageId, file } = await failed();
      const other = await image(id, correlationId);
      await del(id, messageId);
      // What a server that was killed between the removal and its record leaves.
      await mods.pool.query('UPDATE image_removals SET removing = true WHERE channel_id = $1', [id]);
      await fs.rm(file);
      if (images === 0) await fs.rm(other);

      await later();

      expect(await left()).toEqual([]);
      expect(await rowsOf(id)).toBe(0);
      expect(await eventsOf(id)).toEqual([expect.objectContaining({ images, messageIds: [messageId], cutOff: true })]);
    });

    it('counts the images that went, keeps the message of one that could not, and takes that at the next run', async () => {
      const moveToDirectory = path.join(storageDir, 'done');
      const { id, correlationId, messageId, file } = await failed({ postAction: 'MOVE', moveToDirectory });
      await image(id, correlationId);
      await fs.mkdir(moveToDirectory);
      const taken = path.join(moveToDirectory, path.basename(file));
      await fs.writeFile(taken, 'another');
      await del(id, messageId);

      await later();
      expect(await left()).toEqual([file]);
      expect(await rowsOf(id)).toBe(1);
      await expect.poll(() => eventsOf(id)).toEqual(expect.arrayContaining([
        { level: 'WARN', outcome: 'SUCCESS', images: 1, action: 'moved', postAction: 'MOVE', messageIds: [messageId] },
        { level: 'ERROR', outcome: 'FAILURE', errorMessage: expect.stringContaining('1 DICOM image(s) could not be removed') },
      ]));

      await fs.rm(taken);
      unwrap(await removal.removeImagesOfDeleted());
      expect(await left()).toEqual([]);
      expect(await rowsOf(id)).toBe(0);
    });
  });

  describe('the folder', () => {
    it('that is away keeps the rows, is told once, and is done as soon as it is back', async () => {
      const { id, messageId } = await failed();
      await del(id, messageId);
      const away = `${storageDir}-away`;
      await fs.rename(storageDir, away);

      await later();
      unwrap(await removal.removeImagesOfDeleted());

      expect(await rowsOf(id)).toBe(1);
      await expect.poll(() => eventsOf(id)).toEqual([{ level: 'ERROR', outcome: 'FAILURE', errorMessage: expect.stringContaining('ENOENT') }]);

      await fs.rename(away, storageDir);
      unwrap(await removal.removeImagesOfDeleted());
      expect(await left()).toEqual([]);
      expect(await rowsOf(id)).toBe(0);
    });

    it('that is empty may be a mount that is away, so the image is looked for again for 7 days', async () => {
      const { id, messageId, file } = await failed();
      const away = path.join(root, path.basename(file));
      await fs.rename(file, away);
      await del(id, messageId);

      await later();
      expect(await rowsOf(id)).toBe(1);

      await fs.rename(away, file);
      unwrap(await removal.removeImagesOfDeleted());
      expect(await left()).toEqual([file]);

      await olderBy('25 hours');
      unwrap(await removal.removeImagesOfDeleted());
      expect(await left()).toEqual([]);
    });

    it('is not looked in for ever', async () => {
      const { id, messageId, file } = await failed();
      await fs.rm(file);
      await del(id, messageId);
      await later();

      await olderBy('6 days');
      unwrap(await removal.removeImagesOfDeleted());
      expect(await rowsOf(id)).toBe(1);

      await olderBy('2 days');
      unwrap(await removal.removeImagesOfDeleted());
      expect(await rowsOf(id)).toBe(0);
    });

    it('may be empty at one look after weeks in which the image waited, and the image goes all the same', async () => {
      const { id, correlationId, messageId, file } = await failed();
      const next = await channel({ type: 'CHANNEL' });
      const there = await message(next, correlationId, 'ERROR');
      await del(id, messageId);
      await later();
      await olderBy('20 days');
      const away = path.join(root, path.basename(file));
      await fs.rename(file, away);
      unwrap(await removal.removeImagesOfDeleted());

      await fs.rename(away, file);
      await del(next, there);
      await olderBy('25 hours');
      unwrap(await removal.removeImagesOfDeleted());

      expect(await left()).toEqual([]);
    });

    it('is the one that was deployed last, and not one that was only saved since', async () => {
      const { id, messageId } = await failed();
      const saved = unwrap(await mods.ChannelService.getById(id));
      const { DeploymentRecordService } = await import('../../src/services/deployment-record.service.js');
      unwrap(await DeploymentRecordService.record(unwrap(await DeploymentRecordService.loadSaved(id)), actor.userId));
      unwrap(await DeploymentRecordService.markUndeployed(id, true));
      const other = await fs.mkdtemp(path.join(root, 'other-'));
      await mods.pool.query(`UPDATE channels SET source_connector_properties = $2 WHERE id = $1`, [id, { ...saved.sourceConnectorProperties, storageDir: other }]);

      await del(id, messageId);
      await later();

      expect(await left()).toEqual([]);
    });

    it('can be named by a reference to the configuration map', async () => {
      await mods.pool.query('INSERT INTO configuration (category, name, value) VALUES ($1, $2, $3)', ['itest-761', 'images', storageDir]);
      const { id, messageId } = await failed({ storageDir: '${itest-761.images}' });

      await del(id, messageId);
      await later();

      expect(await left()).toEqual([]);
    });
  });
});
