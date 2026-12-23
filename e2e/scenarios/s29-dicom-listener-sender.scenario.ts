// Issue #171. The PACS channel forwards to a TCP Sender so the test sees what arrived;
// a DICOM message is the stored file's path (connector reference).

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { expect } from '@playwright/test';
import { channelExport, dicomListener, dicomSender, tcpSender } from './support/mirth-xml.js';
import { MllpSink } from './support/net.js';
import { dropFolder, list } from './support/files.js';
import { cStore, SAMPLE_DCM } from './support/dicom.js';
import { scenario, mirthId } from './support/scenario.js';

const ROUTER_PORT = 16680;
const PACS_PORT = 16681;
const SINK = 16682;

scenario('S29 DICOM router forwards a stored image to the PACS', async (api) => {
  const routerDir = dropFolder('s29-router');
  const pacsDir = dropFolder('s29-pacs');
  const sink = new MllpSink(SINK);
  await sink.listen();
  try {
    await api.importAndDeploy(channelExport({
      id: mirthId(29, 2),
      name: 'S29 PACS',
      source: { name: 'sourceConnector', ...dicomListener(PACS_PORT, pacsDir, 'S29_PACS'), inbound: 'DICOM', outbound: 'DICOM' },
      destinations: [{ name: 'Archive log', ...tcpSender('127.0.0.1', String(SINK)) }],
    }), ['S29 PACS']);
    await api.importAndDeploy(channelExport({
      id: mirthId(29),
      name: 'S29 DICOM Router',
      source: { name: 'sourceConnector', ...dicomListener(ROUTER_PORT, routerDir, 'S29_ROUTER'), inbound: 'DICOM', outbound: 'DICOM' },
      destinations: [{ name: 'PACS', ...dicomSender('127.0.0.1', String(PACS_PORT), 'S29_PACS', 'S29_ROUTER'), inbound: 'DICOM', outbound: 'DICOM' }],
    }), ['S29 DICOM Router']);

    await cStore(ROUTER_PORT, SAMPLE_DCM, 'S29_CT', 'S29_ROUTER');

    await expect.poll(() => sink.received.length).toBe(1);
    const stored = sink.received[0]!.trim();
    // The PACS stored a real DICOM object: a 128-byte preamble, then "DICM".
    expect(readFileSync(stored).subarray(128, 132).toString('ascii')).toBe('DICM');
    // Both listeners start a file's name with its SOP Instance UID, so the same start means
    // the same image. An imported listener keeps what it stores.
    const uid = basename(stored).split('_')[0]!;
    expect(list(routerDir).filter((name) => name.startsWith(`${uid}_`))).toHaveLength(1);
  } finally {
    await sink.close();
  }
});
