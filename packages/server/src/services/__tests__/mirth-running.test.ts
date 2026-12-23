// D-301 for the queue, source and channel settings of #455: each is carried, or the preview names it,
// and what would lose, change or expose a message holds the channel or gets the safer setting.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import type { MirthConvertResult } from '../mirth-import.service.js';
import { CHANNEL_READER, channelOf, convertChannel, expectHeld, expectWarned, transformer, xml } from '../../../test/mirth-channel.js';

type Changes = Readonly<Record<string, string>>;

const LIBRARY = '<entry><string>Default Resource</string><string>[Default Resource]</string></entry>';
const OWN_LIBRARY = `${LIBRARY}<entry><string>5c000455-0000-4000-8000-0000000000aa</string><string>Lab jars</string></entry>`;
const CHANNEL: Changes = {
  clearGlobalChannelMap: 'true', messageStorageMode: 'DEVELOPMENT', encryptData: 'false', encryptAttachments: 'false', encryptCustomMetaData: 'false',
  removeContentOnCompletion: 'false', removeOnlyFilteredOnCompletion: 'false', removeAttachmentsOnCompletion: 'false', initialState: 'STARTED', storeAttachments: 'true',
  metaDataColumns: '', resourceIds: LIBRARY,
};
const SOURCE: Changes = { responseVariable: 'None', respondAfterProcessing: 'true', processBatch: 'false', firstResponse: 'false', processingThreads: '1', resourceIds: LIBRARY };
const QUEUE: Changes = {
  queueEnabled: 'true', sendFirst: 'false', retryIntervalMillis: '10000', regenerateTemplate: 'false', retryCount: '0', rotate: 'false', includeFilterTransformer: 'false',
  threadCount: '1', threadAssignmentVariable: '', validateResponse: 'false', resourceIds: LIBRARY,
};

const channel = (changed: Changes): MirthConvertResult => convertChannel(CHANNEL_READER, undefined, xml({ ...CHANNEL, ...changed }));

const listener = (changed: Changes): MirthConvertResult => convertChannel({
  transport: 'TCP Listener', className: 'tcp.TcpReceiverProperties', transformer: transformer('HL7V2'),
  properties: `<listenerConnectorProperties version="4.5.0"><host>0.0.0.0</host><port>6661</port></listenerConnectorProperties><sourceConnectorProperties version="4.5.0">${xml({ ...SOURCE, ...changed })}</sourceConnectorProperties>`,
});

const writer = (changed: Changes, own: Changes = {}, enabled = true, channelSettings: Changes = {}): MirthConvertResult => convertChannel(CHANNEL_READER, {
  transport: 'Channel Writer', className: 'vm.VmDispatcherProperties', enabled,
  properties: `<destinationConnectorProperties version="4.5.0">${xml({ ...QUEUE, ...changed })}</destinationConnectorProperties>${xml({ channelId: '5c000455-0000-4000-8000-000000000002', channelTemplate: '${message.encodedData}', mapVariables: '', ...own })}`,
}, xml({ ...CHANNEL, ...channelSettings }));

describe('a Channel Writer', () => {
  it('with Mirth\'s defaults imports without a warning', () => {
    expect(writer({})).toMatchObject({ warnings: [], holds: {} });
  });

  it('that hands variables to the target\'s source map holds the channel', () => {
    expectHeld(writer({}, { mapVariables: '<string>mrn</string><string>visit</string>' }), 'hands mrn, visit to the source map of its target');
    expectWarned(writer({}, { mapVariables: '<string>mrn</string>' }, false), 'hands mrn to the source map of its target');
  });
});

describe('a destination queue', () => {
  it('that runs the filter and transformer again at each try holds the channel', () => {
    expectHeld(writer({ regenerateTemplate: 'true', includeFilterTransformer: 'true' }), 'runs its filter and transformer again at each try');
  });

  it('that fills its template again at each try is named', () => {
    expectWarned(writer({ regenerateTemplate: 'true' }), 'fills its settings again at each try');
  });

  it('is held when the channel does not store what is sent, since the deploy refuses it', () => {
    const held = writer({}, {}, true, { messageStorageMode: 'RAW' });
    expect(channelOf(held).enabled).toBe(false);
    expect(Object.values(held.holds)).toEqual([[expect.stringContaining('it has a queued destination but message storage mode is RAW')]]);
  });

  it('that is off runs nothing again, whatever its other settings say', () => {
    expect(writer({ queueEnabled: 'false', regenerateTemplate: 'true', includeFilterTransformer: 'true', threadAssignmentVariable: 'mrn', threadCount: '4' })).toMatchObject({ warnings: [], holds: {} });
  });

  it('that keeps messages in order by a variable gets one thread, since that variable is not kept', () => {
    const result = writer({ threadAssignmentVariable: 'mrn', threadCount: '4' });
    expectWarned(result, 'over 4 threads in Mirth, those with the same "mrn" in order; here it sends one message at a time, all in order');
    expect(channelOf(result).destinations[0]?.queueThreadCount).toBe(1);
  });

  it('that has several threads is told that it has one here, and keeps the count', () => {
    const result = writer({ threadCount: '4' });
    expectWarned(result, 'over 4 threads in Mirth; here it sends one message at a time, all in order');
    expect(channelOf(result).destinations[0]?.queueThreadCount).toBe(4);
    expect(writer({ threadAssignmentVariable: 'mrn' })).toMatchObject({ warnings: [] });
  });
});

describe('a destination queue that tries a new message first', () => {
  it('holds it back while others wait here too, so nothing is said of the order (D-469)', () => {
    expect(writer({ sendFirst: 'true' }).warnings).toEqual([]);
    expectWarned(writer({ sendFirst: 'true', threadCount: '4' }), 'one message at a time, all in order');
  });

  it('and rotates is told that the new one is sent ahead of them here', () => {
    expectWarned(writer({ sendFirst: 'true', rotate: 'true' }), 'the new one is sent at once, ahead of them');
    expect(writer({ sendFirst: 'true', rotate: 'true', queueEnabled: 'false' }).warnings).toEqual([]);
  });
});

it('a destination queue that rotates is not told that all go in order', () => {
  expectWarned(writer({ rotate: 'true', threadCount: '4' }), 'one message at a time, so a busy queue');
});

describe('a Mirth 3.0 export, which names the groups of settings otherwise', () => {
  const inOldGroup = (settings: Changes): MirthConvertResult => convertChannel(CHANNEL_READER, {
    transport: 'Channel Writer', className: 'vm.VmDispatcherProperties',
    properties: `<queueConnectorProperties>${xml(settings)}</queueConnectorProperties>${xml({ channelId: '5c000455-0000-4000-8000-000000000002', channelTemplate: '${message.encodedData}' })}`,
  });
  const oldListener = (group: Changes, own: Changes = {}): MirthConvertResult => convertChannel({
    transport: 'TCP Listener', className: 'tcp.TcpReceiverProperties', transformer: transformer('HL7V2'),
    properties: `<listenerConnectorProperties><host>0.0.0.0</host><port>6661</port></listenerConnectorProperties><responseConnectorProperties>${xml(group)}</responseConnectorProperties>${xml(own)}`,
  });

  it('keeps its queue, and names what of it runs differently', () => {
    const result = inOldGroup({ queueEnabled: 'true', sendFirst: 'false', retryIntervalMillis: '7000', threadCount: '4' });
    expect(channelOf(result).destinations[0]).toMatchObject({ queueMode: 'ALWAYS', retryIntervalMs: 7000 });
    expectWarned(result, 'over 4 threads in Mirth');
    expectHeld(inOldGroup({ queueEnabled: 'true', regenerateTemplate: 'true', includeFilterTransformer: 'true' }), 'runs its filter and transformer again');
  });

  it('keeps how its source answers', () => {
    const result = oldListener({ responseVariable: 'Auto-generate (After source transformer)', respondAfterProcessing: 'false' });
    expect(channelOf(result).responseMode).toBe('AUTO_AFTER_TRANSFORMER');
    expectWarned(result, 'answers before it processes a message');
  });

  it('answers a batch as its first message', () => {
    expectWarned(oldListener({ responseVariable: 'None' }, { processBatch: 'true' }), 'answers a batch as its first message');
  });
});

describe('a source', () => {
  it('with Mirth\'s defaults imports without a warning', () => {
    expect(listener({})).toMatchObject({ warnings: [], holds: {} });
  });

  it('that answers before it processes a message is named: here the sender waits for the destinations', () => {
    expectWarned(listener({ respondAfterProcessing: 'false' }), 'answers before it processes a message');
  });

  it('that answers before it processes a message imports as On receipt, which does that too', () => {
    const result = listener({ responseVariable: 'Auto-generate (Before processing)', respondAfterProcessing: 'false' });
    expect(channelOf(result).responseMode).toBe('AUTO_BEFORE');
    expect(result.warnings).toEqual([]);
  });

  it('that answers a success once a message is processed imports as On receipt, and is named: its sender no longer waits', () => {
    const result = listener({ responseVariable: 'Auto-generate (Before processing)' });
    expect(channelOf(result).responseMode).toBe('AUTO_BEFORE');
    expectWarned(result, 'its sender waits in Mirth until the message is processed');
  });

  it.each(['METADATA', 'DISABLED'])('that answers on receipt is held when the channel stores no message (%s), since the deploy refuses it', (messageStorageMode) => {
    const imported = (mode: string): MirthConvertResult => convertChannel({
      ...CHANNEL_READER, properties: `<sourceConnectorProperties version="4.5.0">${xml({ ...SOURCE, responseVariable: 'Auto-generate (Before processing)' })}</sourceConnectorProperties>`,
    }, undefined, xml({ ...CHANNEL, messageStorageMode: mode }));

    const held = imported(messageStorageMode);
    expect(channelOf(held).enabled).toBe(false);
    expect(Object.values(held.holds)).toEqual([[expect.stringContaining(`storage mode ${messageStorageMode} stores no message`)]]);
    expect(channelOf(imported('RAW')).enabled).toBe(true);
  });

  it('that answers on receipt works on one message at a time, and gives a batch no answer of its own', () => {
    const result = listener({ responseVariable: 'Auto-generate (Before processing)', respondAfterProcessing: 'false', processingThreads: '4', processBatch: 'true', firstResponse: 'true' });
    expectWarned(result, 'here it works on one at a time');
    expect(result.warnings.join(' ')).not.toContain('answers a batch');
  });

  it.each([
    ['JavaScript Reader', 'js.JavaScriptReceiverProperties', '<script>return [];</script>'],
    ['DICOM Listener', 'dimse.DICOMReceiverProperties', '<listenerConnectorProperties><host>0.0.0.0</host><port>104</port></listenerConnectorProperties>'],
  ])('that nobody waits for (%s) is not', (transport, className, own) => {
    const result = convertChannel({
      transport, className, properties: `<sourceConnectorProperties version="4.5.0">${xml({ ...SOURCE, respondAfterProcessing: 'false' })}</sourceConnectorProperties>${own}`,
    });
    expect(result.warnings.join(' ')).not.toContain('answers before');
  });

  it.each([['HTTP Listener', 'http.HttpReceiverProperties'], ['Channel Reader', 'vm.VmReceiverProperties']])('that answers before it processes is named for a %s too', (transport, className) => {
    const result = convertChannel({ transport, className, properties: `<sourceConnectorProperties version="4.5.0">${xml({ ...SOURCE, respondAfterProcessing: 'false' })}</sourceConnectorProperties>` });
    expectWarned(result, 'answers before it processes a message');
  });

  it('that processes several messages at once is named', () => {
    expectWarned(listener({ processingThreads: '4' }), 'processes up to 4 messages at once');
  });

  it('that answers a batch with the answer to its first message is named, and only when it splits batches', () => {
    expectWarned(listener({ processBatch: 'true', firstResponse: 'true' }), 'answers a batch as its first message');
    expect(listener({ firstResponse: 'true' }).warnings).toEqual([]);
  });
});

describe('a channel', () => {
  it('with Mirth\'s defaults imports without a warning', () => {
    expect(channel({})).toMatchObject({ warnings: [], holds: {} });
  });

  it('that keeps its global channel map over a deploy is named', () => {
    expectWarned(channel({ clearGlobalChannelMap: 'false' }), 'keeps its global channel map when it is deployed again');
  });

  it('that encrypts its attachments encrypts its messages, which hold them here', () => {
    const result = channel({ encryptAttachments: 'true' });
    expect(channelOf(result).encryptData).toBe(true);
    expectWarned(result, 'encrypts only its attachments');
    expect(channel({ encryptAttachments: 'true', encryptData: 'true' }).warnings).toEqual([]);
  });

  it('that encrypts its metadata columns is held: they would be readable here', () => {
    const column = '<metaDataColumn><name>MRN</name><type>STRING</type><mappingName>mrn</mappingName></metaDataColumn>';
    expectHeld(channel({ encryptCustomMetaData: 'true', metaDataColumns: column }), 'encrypts its custom metadata columns MRN in Mirth');
    expect(channel({ encryptCustomMetaData: 'true', metaDataColumns: column.replace('STRING', 'NUMBER') }).holds).toEqual({});
    expect(channel({ encryptCustomMetaData: 'true' }).holds).toEqual({});
  });

  it.each(['false', 'true'])('that encrypts the images of its DICOM Listener is held: here they are plain files (encryptData %s)', (encryptData) => {
    const result = convertChannel({
      transport: 'DICOM Listener', className: 'dimse.DICOMReceiverProperties', properties: '<listenerConnectorProperties><host>0.0.0.0</host><port>104</port></listenerConnectorProperties><dest>/images</dest>',
    }, undefined, xml({ ...CHANNEL, encryptAttachments: 'true', encryptData }));
    expectHeld(result, 'encrypts its DICOM images in Mirth');
    expect(result.warnings.join(' ')).not.toContain('stay inside the message');
  });

  it('that removes only the content of filtered messages keeps all content', () => {
    const result = channel({ removeContentOnCompletion: 'true', removeOnlyFilteredOnCompletion: 'true' });
    expect(channelOf(result).removeContentOnCompletion).toBe(false);
    expectWarned(result, 'removes only the content of filtered messages');
    expect(channel({ removeOnlyFilteredOnCompletion: 'true' }).warnings).toEqual([]);
    expect(channelOf(channel({ removeContentOnCompletion: 'true' })).removeContentOnCompletion).toBe(true);
  });

  it.each([
    ['channel', () => channel({ resourceIds: OWN_LIBRARY })],
    ['source', () => listener({ resourceIds: OWN_LIBRARY })],
    ['destination', () => writer({ resourceIds: OWN_LIBRARY })],
  ])('with a library of its own on its %s is named', (_where, convert) => {
    expectWarned(convert(), 'loads the libraries Lab jars');
  });

  it('with a library in an export before Mirth 3.4, which has only IDs, is named', () => {
    expectWarned(channel({ resourceIds: '<string>Default Resource</string><string>5c000455</string>' }), 'loads the libraries 5c000455');
  });

  it('names a library once', () => {
    const result = convertChannel({ ...CHANNEL_READER, properties: `<sourceConnectorProperties version="4.5.0">${xml({ ...SOURCE, resourceIds: OWN_LIBRARY })}</sourceConnectorProperties>` }, undefined, xml({ ...CHANNEL, resourceIds: OWN_LIBRARY }));
    expectWarned(result, 'loads the libraries Lab jars in Mirth');
  });
});
