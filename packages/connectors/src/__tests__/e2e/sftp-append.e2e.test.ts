import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONTENT_TYPE } from '@galvanigraph/core-models';
import { startSftpServer, type TestSftpServer } from '../../__fixtures__/sftp-server.js';
import { ChannelReceiver, SftpDispatcher, clearChannelRegistry, getChannelDispatcher } from '../../index.js';
import { deployChannel, teardownAll, type DeployedChannel } from './support/e2e-harness.js';

const MESSAGE = 'x'.repeat(150_000);

let server: TestSftpServer | null = null;
let deployed: DeployedChannel[] = [];

afterEach(async () => {
  await teardownAll(deployed);
  deployed = [];
  await server?.close();
  server = null;
  clearChannelRegistry();
});

async function appendTo(target: TestSftpServer, channelId: string, queueMode: 'ON_FAILURE' | 'ALWAYS'): Promise<DeployedChannel> {
  const channel = await deployChannel({
    channelId,
    dataType: 'RAW',
    source: new ChannelReceiver({ channelId }),
    destinations: [{
      metaDataId: 1, name: 'Log', queueMode, retryIntervalMs: 50,
      connector: new SftpDispatcher({ ...target.options, remoteDirectory: '/out', fileNameTemplate: 'log.txt', appendMode: true, tempFileEnabled: false }),
    }],
  });
  deployed.push(channel);
  await getChannelDispatcher(channelId)?.({ content: MESSAGE, sourceMap: {} });
  return channel;
}

const statusOf = (channel: DeployedChannel): string | undefined => channel.store.connectorMessages.find((m) => m.metaDataId === 1)?.status;

describe('an SFTP append that a destination with a queue makes (#978)', () => {
  it.each([
    ['sent at once, queuing on failure', '00000000-0000-0000-0000-0000sftpapp1', 'ON_FAILURE'],
    ['sent from the queue', '00000000-0000-0000-0000-0000sftpapp2', 'ALWAYS'],
  ] as const)('ends in ERROR when it is cut off, and is not sent again (%s)', async (_how, id, queueMode) => {
    server = await startSftpServer('/out');
    server.rules.failWritesAfter = { matches: () => true, bytes: 100_000 };

    const channel = await appendTo(server, id, queueMode);

    await vi.waitFor(() => { expect(statusOf(channel)).toBe('ERROR'); }, { timeout: 10_000, interval: 10 });
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toContain('/out/log.txt may hold part or all of this message, so it is not appended again');
  });

  it('ends in ERROR, and does not go back on the queue, when a halt ends it after the file was opened', async () => {
    server = await startSftpServer('/out');
    let begun = (): void => undefined;
    const writing = new Promise<void>((resolve) => { begun = resolve; });
    server.rules.onWrite = () => { begun(); return new Promise<void>(() => undefined); };
    const channel = await appendTo(server, '00000000-0000-0000-0000-0000sftpapp4', 'ALWAYS');
    await writing;

    expect((await channel.runtime.halt()).ok).toBe(true);

    expect(statusOf(channel)).toBe('ERROR');
    expect(channel.store.contentOf(1, 1, CONTENT_TYPE.ERROR)).toContain('may hold part or all of this message, so it is not appended again');
  });

  it('is sent again when the server did not open the file, and is then there once', async () => {
    server = await startSftpServer('/out');
    server.rules.denyNewFiles = true;

    const channel = await appendTo(server, '00000000-0000-0000-0000-0000sftpapp3', 'ON_FAILURE');
    expect(statusOf(channel)).toBe('QUEUED');
    server.rules.denyNewFiles = false;

    await vi.waitFor(() => { expect(statusOf(channel)).toBe('SENT'); }, { timeout: 10_000, interval: 10 });
    expect(server.text('/out/log.txt')).toBe(MESSAGE);
  });
});
