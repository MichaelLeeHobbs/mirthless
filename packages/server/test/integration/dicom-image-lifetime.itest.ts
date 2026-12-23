// A DICOM Listener's image lives until nothing can still need it, whichever message has its path (#753):
// real channels, with an HTTP server that takes or refuses each send.

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { CONTENT_TYPE, createChannelSchema } from '@galvanigraph/core-models';
import { DicomDispatcher } from '@galvanigraph/connectors';
import { adminActor, closeServer, deleteTestChannel, describeIntegration, listen, loadServerModules, lookedTwice, unwrap, WAIT, type ServerModules, type TestActor } from './_setup.js';

const SAMPLE = path.resolve(import.meta.dirname, '../../../connectors/src/__tests__/e2e/fixtures/sample.dcm');

describeIntegration('How long a DICOM Listener keeps an image (real Postgres)', () => {
  let mods: ServerModules;
  let actor: TestActor;
  let deployment: typeof import('../../src/services/deployment.service.js').DeploymentService;
  let reprocess: typeof import('../../src/services/message-reprocess.service.js').MessageReprocessService;
  let engineMod: typeof import('../../src/engine.js');
  let shutdown: typeof import('../../src/lib/shutdown.js');
  let root: string;
  let storageDir: string;
  let partner: { readonly server: Server; readonly base: string };
  /** What the partner answers, and what it was sent. */
  let answer: number;
  let received: string[];
  const created: string[] = [];

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'itest-dicom-')));
    vi.stubEnv('FILE_CONNECTOR_ROOTS', root);
    mods = await loadServerModules();
    actor = await adminActor(mods.pool);
    deployment = (await import('../../src/services/deployment.service.js')).DeploymentService;
    reprocess = (await import('../../src/services/message-reprocess.service.js')).MessageReprocessService;
    engineMod = await import('../../src/engine.js');
    shutdown = await import('../../src/lib/shutdown.js');
    partner = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      req.on('end', () => {
        if (answer < 300) received.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(answer).end();
      });
    });
  });

  beforeEach(async () => {
    storageDir = await fs.mkdtemp(path.join(root, 'images-'));
    answer = 200;
    received = [];
  });

  afterEach(async () => {
    await shutdown.undeployAll(engineMod.getEngine(), { error: () => {} });
    for (const id of created.splice(0).reverse()) await deleteTestChannel(mods, id);
  });

  afterAll(async () => {
    if (engineMod) await engineMod.getEngine().dispose();
    await closeServer(partner?.server);
    await mods?.pool.query('DELETE FROM users WHERE id = $1', [actor.userId]);
    await mods?.pool.end();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function openPort(): Promise<number> {
    const { server } = await listen(() => undefined);
    const { port } = server.address() as AddressInfo;
    await closeServer(server);
    return port;
  }

  const toPartner = (queueMode: 'NEVER' | 'ALWAYS'): Record<string, unknown> => ({
    name: 'Partner', connectorType: 'HTTP', queueMode, retryIntervalMs: 100, retryCount: 0, properties: { url: partner.base, method: 'POST' },
  });

  interface Channel { readonly id: string; readonly name: string }

  async function channel(source: Readonly<Record<string, unknown>>, destination: Readonly<Record<string, unknown>>): Promise<Channel> {
    const name = `itest-753-${randomUUID()}`;
    const { id } = unwrap(await mods.ChannelService.create(createChannelSchema.parse({
      name, enabled: true, responseMode: 'AUTO_AFTER_DESTINATIONS', inboundDataType: 'RAW', outboundDataType: 'RAW',
      properties: { initialState: 'STARTED', messageStorageMode: 'PRODUCTION' }, ...source, destinations: [destination],
    }), actor));
    created.push(id);
    unwrap(await deployment.deploy(id, actor));
    return { id, name };
  }

  /** The channel under test, and a send of one image to it. */
  async function listener(destination: Readonly<Record<string, unknown>>, settings: Readonly<Record<string, unknown>> = {}): Promise<Channel & { readonly port: number; readonly store: () => Promise<void> }> {
    const port = await openPort();
    const made = await channel({
      sourceConnectorType: 'DICOM', sourceConnectorProperties: { port, storageDir, postAction: 'DELETE' },
      ...settings,
    }, destination);
    return {
      ...made,
      port,
      store: async () => {
        const sender = new DicomDispatcher({
          host: '127.0.0.1', port, calledAETitle: 'GALVANIGRAPH', callingAETitle: 'SCANNER', maxRetries: 0, retryDelayMs: 0, timeoutMs: WAIT.timeout, roots: { allowed: [path.dirname(SAMPLE)], denied: [] },
        });
        unwrap(await sender.onDeploy());
        unwrap(await sender.onStart());
        const sent = unwrap(await sender.send({ channelId: 'test', messageId: 1, metaDataId: 1, content: SAMPLE, dataType: 'RAW' }, new AbortController().signal));
        expect(sent).toMatchObject({ status: 'SENT' });
      },
    };
  }

  const images = async (): Promise<string[]> => (await fs.readdir(storageDir)).filter((name) => name.endsWith('.dcm'));

  /** The destination of each message, in the order they were made. */
  async function statuses(channelId: string): Promise<string[]> {
    const { rows } = await mods.pool.query<{ status: string }>('SELECT status FROM connector_messages WHERE channel_id = $1 AND meta_data_id = 1 ORDER BY message_id', [channelId]);
    return rows.map(({ status }) => status);
  }

  async function firstMessage(channelId: string): Promise<number> {
    const { rows } = await mods.pool.query<{ id: string }>('SELECT min(id) AS id FROM messages WHERE channel_id = $1', [channelId]);
    return Number(rows[0]!.id);
  }

  /** The start of the Listener looks at its folder at once, where a running one does it every 30 seconds. */
  async function restart({ id }: Channel): Promise<void> {
    unwrap(await deployment.stop(id, actor));
    unwrap(await deployment.start(id, actor));
  }

  const isGone = async (): Promise<void> => { await expect.poll(images).toEqual([]); };

  it('deletes the image once its only destination has it', async () => {
    const { store } = await listener(toPartner('NEVER'));
    await store();
    await isGone();
    expect(received).toHaveLength(1);
  });

  it('stores the tags of an image with its message, so that a filter reads them again after a server stop', async () => {
    const { id, store } = await listener(toPartner('NEVER'));
    await store();
    const { rows } = await mods.pool.query<{ content: string }>('SELECT content FROM message_content WHERE channel_id = $1 AND meta_data_id = 0 AND content_type = $2', [id, CONTENT_TYPE.SOURCE_MAP]);
    expect(rows.map(({ content }) => JSON.parse(content) as unknown)).toEqual([expect.objectContaining({ callingAE: 'SCANNER', SOPInstanceUID: expect.any(String), correlationId: expect.any(String) })]);
  });

  it('keeps the image of a message that was answered on receipt until it has run and is delivered', async () => {
    answer = 503;
    const { id, store } = await listener(toPartner('ALWAYS'), { responseMode: 'AUTO_BEFORE' });
    await store();
    await expect.poll(() => statuses(id)).toEqual(['QUEUED']);
    await restart({ id, name: '' });
    await lookedTwice();
    expect(await images()).toHaveLength(1);

    answer = 200;
    await expect.poll(() => statuses(id)).toEqual(['SENT']);
    await restart({ id, name: '' });
    await isGone();
  });

  it('keeps the image while another channel has its path on a queue, and deletes it after that', async () => {
    answer = 503;
    const second = await channel({ sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {} }, toPartner('ALWAYS'));
    const first = await listener({ name: 'Next', connectorType: 'CHANNEL', queueMode: 'ALWAYS', retryIntervalMs: 100, properties: { targetChannelId: second.id } });
    await first.store();
    await expect.poll(() => statuses(first.id)).toEqual(['SENT']);
    await restart(first);
    await lookedTwice();
    const [image, ...others] = await images();
    expect([image, others]).toEqual([expect.any(String), []]);

    answer = 200;
    await expect.poll(() => statuses(second.id)).toEqual(['SENT']);
    expect(received).toEqual([path.join(storageDir, image!)]);
    await restart(first);
    await isGone();
  });

  it('keeps the image while a channel that a script handed its path to has it on a queue', async () => {
    answer = 503;
    const second = await channel({ sourceConnectorType: 'CHANNEL', sourceConnectorProperties: {} }, toPartner('ALWAYS'));
    const first = await listener({ name: 'Script', connectorType: 'JAVASCRIPT', queueMode: 'ALWAYS', properties: { script: `await routeMessage('${second.name}', String(msg)); return 1;` } });
    await first.store();
    await expect.poll(() => statuses(first.id)).toEqual(['SENT']);
    await restart(first);
    await lookedTwice();
    expect(await images()).toHaveLength(1);

    answer = 200;
    await expect.poll(() => statuses(second.id)).toEqual(['SENT']);
    await restart(first);
    await isGone();
  });

  it('deletes the image of a failed message once a reprocess of its reprocess is delivered', async () => {
    answer = 400;
    const first = await listener(toPartner('NEVER'));
    await first.store();
    await expect.poll(() => statuses(first.id)).toEqual(['ERROR']);
    await restart(first);
    await lookedTwice();
    expect(await images()).toHaveLength(1);

    const { newMessageId } = unwrap(await reprocess.reprocessMessage(first.id, await firstMessage(first.id)));
    await expect.poll(() => statuses(first.id)).toEqual(['ERROR', 'ERROR']);
    answer = 200;
    unwrap(await reprocess.reprocessMessage(first.id, newMessageId));
    await expect.poll(() => statuses(first.id)).toEqual(['ERROR', 'ERROR', 'SENT']);
    await restart(first);
    await isGone();
  });

  it('deletes the image of a failed message once its destination is sent again', async () => {
    answer = 400;
    const first = await listener({ ...toPartner('ALWAYS'), retryCount: 1 });
    await first.store();
    await expect.poll(() => statuses(first.id)).toEqual(['ERROR']);

    answer = 200;
    unwrap(await reprocess.resendDestination(first.id, await firstMessage(first.id), 1));
    await expect.poll(() => statuses(first.id)).toEqual(['SENT']);
    await restart(first);
    await isGone();
  });

  const toPacs = (port: number, queueMode: 'NEVER' | 'ALWAYS'): Record<string, unknown> => ({
    name: 'PACS', connectorType: 'DICOM', queueMode, retryIntervalMs: 100, retryCount: 0, properties: { host: '127.0.0.1', port, maxRetries: 0 },
  });

  /** The seed has a global preprocessor outside production, which could change any path. */
  async function withoutGlobalPreprocessor<T>(work: () => Promise<T>): Promise<T> {
    const { rows } = await mods.pool.query<{ script: string }>("SELECT script FROM global_scripts WHERE script_type = 'PREPROCESSOR'");
    await mods.pool.query("UPDATE global_scripts SET script = '' WHERE script_type = 'PREPROCESSOR'");
    try {
      return await work();
    } finally {
      if (rows[0]) await mods.pool.query("UPDATE global_scripts SET script = $1 WHERE script_type = 'PREPROCESSOR'", [rows[0].script]);
    }
  }

  it('refuses to reprocess a message whose image is gone when only its raw content is stored and no script can change it', async () => {
    const pacs = await listener(toPartner('NEVER'));
    const router = await withoutGlobalPreprocessor(() => listener(toPacs(pacs.port, 'NEVER'), { properties: { initialState: 'STARTED', messageStorageMode: 'RAW' } }));
    await router.store();
    await expect.poll(() => statuses(router.id)).toEqual(['SENT']);
    await restart(router);
    await isGone();

    expect(await reprocess.reprocessMessage(router.id, await firstMessage(router.id))).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await statuses(router.id)).toEqual(['SENT']);
  });

  it('reprocesses a message that failed with a wrong path, once the script gives the right one', async () => {
    const pacs = await listener(toPartner('NEVER'));
    const router = await listener(toPacs(pacs.port, 'NEVER'), {
      transformers: [{ inboundDataType: 'RAW', outboundDataType: 'RAW', steps: [{
        type: 'JAVASCRIPT', script: `if (!$gc('corrected')) msg = ${JSON.stringify(path.join(storageDir, 'typo', 'image.dcm'))}; $gc('corrected', true);`,
      }] }],
    });
    await router.store();
    await expect.poll(() => statuses(router.id)).toEqual(['ERROR']);

    unwrap(await reprocess.reprocessMessage(router.id, await firstMessage(router.id)));
    await expect.poll(() => statuses(router.id)).toEqual(['ERROR', 'SENT']);
  });

  it('sends a message whose image is gone again only once someone has put the image back', async () => {
    const pacs = await listener(toPartner('NEVER'));
    const router = await listener(toPacs(pacs.port, 'ALWAYS'));
    await router.store();
    await expect.poll(() => statuses(router.id)).toEqual(['SENT']);
    await restart(router);
    await isGone();
    const messageId = await firstMessage(router.id);

    const gone = expect.stringMatching(/"PACS" needs DICOM file [0-9a-f]{12}, which is gone or out of reach/) as string;
    expect(await reprocess.reprocessMessage(router.id, messageId)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: gone } });
    expect(await reprocess.resendDestination(router.id, messageId, 1)).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: gone } });
    expect(await statuses(router.id)).toEqual(['SENT']);

    const { rows } = await mods.pool.query<{ content: string }>('SELECT content FROM message_content WHERE channel_id = $1 AND meta_data_id = 0 AND content_type = $2', [router.id, CONTENT_TYPE.RAW]);
    await fs.copyFile(SAMPLE, rows[0]!.content);
    unwrap(await reprocess.reprocessMessage(router.id, messageId));
    await expect.poll(() => statuses(router.id)).toEqual(['SENT', 'SENT']);
    await expect.poll(() => statuses(pacs.id)).toEqual(['SENT', 'SENT']);
  });
});
