// D-301 for the TCP, database, batch and data type settings of #455: each is carried, or the preview
// names it, and what would lose or change a message holds the channel.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import type { MirthConvertResult } from '../mirth-import.service.js';
import { validateConnectorProperties } from '../connector-validation.service.js';
import {
  CHANNEL_READER, NO_QUEUE, QUEUE, STEP, convertChannel, destinationSettings, expectHeld, expectWarned, sourceSettings, transformer, xml,
} from '../../../test/mirth-channel.js';

/** Null leaves a setting out, as an older export does. */
type Changes = Readonly<Record<string, string | null>>;

const LISTENER: Changes = {
  serverMode: 'true', remoteAddress: '', remotePort: '', overrideLocalBinding: 'false', reconnectInterval: '5000', receiveTimeout: '0', bufferSize: '65536',
  maxConnections: '10', keepConnectionOpen: 'true', dataTypeBinary: 'false', charsetEncoding: 'UTF-8', respondOnNewConnection: '0', responseAddress: '', responsePort: '',
};
const SENDER: Changes = {
  serverMode: 'false', remoteAddress: 'partner.example', remotePort: '6661', overrideLocalBinding: 'false', localAddress: '0.0.0.0', localPort: '0', sendTimeout: '5000',
  bufferSize: '65536', maxConnections: '10', keepConnectionOpen: 'false', checkRemoteHost: 'false', responseTimeout: '5000', ignoreResponse: 'false',
  queueOnResponseTimeout: 'true', dataTypeBinary: 'false', charsetEncoding: 'UTF-8', template: '${message.encodedData}',
};
const READER: Changes = {
  driver: 'org.postgresql.Driver', url: 'jdbc:postgresql://db.example:5432/app?sslmode=disable', username: 'u', password: 'p', select: 'SELECT id FROM t', update: '', useScript: 'false',
  aggregateResults: 'false', cacheResults: 'true', keepConnectionOpen: 'true', updateMode: '1', retryCount: '3', retryInterval: '10000', fetchSize: '1000', encoding: 'DEFAULT_ENCODING',
};
const POLL: Changes = { pollingType: 'INTERVAL', pollOnStart: 'false', pollingFrequency: '5000' };
const VALIDATION: Changes = { successfulACKCode: 'AA,CA', errorACKCode: 'AE,CE', rejectedACKCode: 'AR,CR', validateMessageControlId: 'true' };

const HL7_SOURCE = transformer('HL7V2');

function listener(changed: Changes = {}, options: { readonly source?: string; readonly transformer?: string; readonly port?: string; readonly answer?: string } = {}): MirthConvertResult {
  return convertChannel({
    transport: 'TCP Listener', className: 'tcp.TcpReceiverProperties', transformer: options.transformer ?? HL7_SOURCE,
    properties: `<listenerConnectorProperties version="4.5.0"><host>0.0.0.0</host><port>${options.port ?? '6661'}</port></listenerConnectorProperties>`
      + `<sourceConnectorProperties version="4.5.0"><responseVariable>${options.answer ?? 'Auto-generate (After source transformer)'}</responseVariable>${options.source ?? ''}</sourceConnectorProperties>${xml({ ...LISTENER, ...changed })}`,
  });
}

interface SenderOptions {
  readonly queue?: string;
  readonly validation?: Changes;
  readonly answerType?: string;
  readonly enabled?: boolean;
}

function sender(changed: Changes = {}, options: SenderOptions = {}): MirthConvertResult {
  return convertChannel(CHANNEL_READER, {
    transport: 'TCP Sender', className: 'tcp.TcpDispatcherProperties', enabled: options.enabled ?? true,
    properties: (options.queue ?? NO_QUEUE) + xml({ ...SENDER, ...changed }),
    responseTransformer: transformer(options.answerType ?? 'HL7V2', `<responseValidationProperties>${xml({ ...VALIDATION, ...options.validation })}</responseValidationProperties>`),
  });
}

function databaseReader(changed: Changes = {}, poll: Changes = {}, answer = 'None'): MirthConvertResult {
  return convertChannel({
    transport: 'Database Reader', className: 'jdbc.DatabaseReceiverProperties', transformer: transformer('JSON'),
    properties: `<pollConnectorProperties version="4.5.0">${xml({ ...POLL, ...poll })}</pollConnectorProperties><sourceConnectorProperties version="4.5.0"><responseVariable>${answer}</responseVariable></sourceConnectorProperties>${xml({ ...READER, ...changed })}`,
  });
}

describe('a TCP Listener', () => {
  it('with Mirth\'s defaults imports without a warning', () => {
    expect(listener()).toMatchObject({ warnings: [], holds: {} });
  });

  it.each([
    ['connects to the partner itself', { serverMode: 'false', remoteAddress: 'partner.example', remotePort: '7000' }, 'connects to the partner in Mirth'],
    ['answers on a connection of its own', { respondOnNewConnection: '1', responseAddress: 'partner.example', responsePort: '7001' }, 'sends its answers to partner.example:7001'],
  ])('that %s holds the channel', (_what, changed, text) => {
    expectHeld(listener(changed), text);
  });

  it('that connects to the partner does not take the partner\'s address as the one to listen on', () => {
    expect(sourceSettings(listener({ serverMode: 'false', remoteAddress: 'partner.example', remotePort: '7000' }))).toMatchObject({ host: '0.0.0.0', port: 6661 });
  });

  it('of Mirth before 3.0.2, whose partner is where the listening address was, names the partner and listens on neither', () => {
    const result = convertChannel({
      transport: 'TCP Listener', className: 'tcp.TcpReceiverProperties', transformer: HL7_SOURCE,
      properties: '<listenerConnectorProperties version="3.0.1"><host>partner.example</host><port>7000</port></listenerConnectorProperties><serverMode>false</serverMode>',
    });
    expectHeld(result, 'connects to the partner in Mirth (partner.example:7000)');
    expect(sourceSettings(result)).not.toHaveProperty('host');
    expect(sourceSettings(result)).not.toHaveProperty('port');
  });

  it('that gives no answer is not told where its answers go', () => {
    expect(listener({ respondOnNewConnection: '1', responseAddress: 'partner.example', responsePort: '7001' }, { answer: 'None' })).toMatchObject({ warnings: [], holds: {} });
    expect(listener({ respondOnNewConnection: '2' }, { answer: 'None' }).warnings).toEqual([]);
  });

  it('with a receive timeout keeps a quiet connection in Mirth too, so nothing is said', () => {
    expect(listener({ receiveTimeout: '60000' }).warnings).toEqual([]);
  });

  it('keeps its connection limit', () => {
    const settings = sourceSettings(listener({ maxConnections: '50' }));
    expect(settings).toMatchObject({ maxConnections: 50 });
    expect(validateConnectorProperties('TCP_MLLP', 'source', settings).ok).toBe(true);
    expect(sourceSettings(listener({ maxConnections: '0' }))).not.toHaveProperty('maxConnections');
  });

  it('keeps a port that the deploy fills', () => {
    expect(sourceSettings(listener({}, { port: '${adtPort}' }))).toMatchObject({ port: '${adtPort}' });
  });

  it('names what else runs differently in one warning', () => {
    const result = listener({ keepConnectionOpen: 'false', respondOnNewConnection: '2' });
    expectWarned(result, 'after each answer');
    expectWarned(result, 'an answer it could not give before a restart');
    expect(result.warnings).toHaveLength(1);
  });

  it('of Mirth 3.0, which had the batch setting among its own, keeps it', () => {
    expect(sourceSettings(listener({ processBatch: 'true' }))).toMatchObject({ processBatch: true });
    expect(sourceSettings(listener({ processBatch: 'true' }, { source: '<processBatch>false</processBatch>' }))).not.toHaveProperty('processBatch');
  });

  it('that splits its batch with a script holds the channel, and one that splits on MSH does not', () => {
    const split = (splitType: string, dataType = 'HL7V2'): MirthConvertResult => listener({}, {
      source: '<processBatch>true</processBatch><firstResponse>false</firstResponse>',
      transformer: transformer(dataType, `<batchProperties><splitType>${splitType}</splitType><batchScript>return '';</batchScript></batchProperties>`),
    });
    expectHeld(split('JavaScript'), 'splits a batch with a script');
    expect(split('MSH_Segment').holds).toEqual({});
    const raw = Object.values(split('JavaScript', 'RAW').holds).flat().join(' ');
    expect(raw).toContain('only supported for HL7V2');
    expect(raw).not.toContain('at each MSH segment');
  });
});

describe('a TCP Sender', () => {
  it('with Mirth\'s defaults imports without a warning and waits for the answer as long as Mirth', () => {
    const result = sender();
    expect(result).toMatchObject({ warnings: [], holds: {} });
    expect(destinationSettings(result)).toMatchObject({ responseTimeout: 5000 });
    expect(validateConnectorProperties('TCP_MLLP', 'destination', destinationSettings(result)).ok).toBe(true);
  });

  it('that waits for the partner to connect holds the channel', () => {
    expectHeld(sender({ serverMode: 'true' }), 'waits for the partner to connect in Mirth');
  });

  it('keeps a wait above 5 minutes', () => {
    const result = sender({ responseTimeout: '600000' });
    expect(result.warnings).toEqual([]);
    expect(destinationSettings(result)).toMatchObject({ responseTimeout: 600000 });
  });

  it('that waits for an answer without a limit is warned about', () => {
    const result = sender({ responseTimeout: '0' });
    expectWarned(result, 'waits for an answer without a limit');
    expect(destinationSettings(result)).toMatchObject({ responseTimeout: 300000 });
  });

  it('that connects from an address of its choice is warned about', () => {
    expectWarned(sender({ overrideLocalBinding: 'true', localAddress: '10.0.0.5' }), 'connects from the address 10.0.0.5');
  });

  const UNVALIDATED: ReadonlyArray<readonly [string, Record<string, string>, SenderOptions]> = [
    ['does not validate the answer', {}, { queue: '<validateResponse>false</validateResponse>' }],
    ['does not validate it, as Mirth 3.0 wrote that', { processHL7ACK: 'false' }, {}],
    ['gets answers that are not HL7', {}, { answerType: 'RAW' }],
  ];
  const LENIENT: ReadonlyArray<readonly [string, SenderOptions, string]> = [
    ['counts a refusal as delivered', { validation: { rejectedACKCode: '', successfulACKCode: 'AA,CA,AR,CR' } }, 'takes the answers AR, CR as delivered'],
  ];
  const withQueue = (queue: string, options: SenderOptions): string => queue.replace('</destinationConnectorProperties>', `${options.queue ?? ''}</destinationConnectorProperties>`);

  it.each(UNVALIDATED)('that %s is warned about, with a queue or without', (_what, properties, options) => {
    expectWarned(sender(properties, { ...options, queue: withQueue(QUEUE, options) }), 'takes any answer as delivered in Mirth; here a message is an ERROR, though the partner got it, unless the partner answers AA or CA, and the queue sends it again after an answer that is no HL7 acknowledgement');
    expectWarned(sender(properties, { ...options, queue: withQueue(NO_QUEUE, options) }), 'takes any answer as delivered in Mirth; here a message is an ERROR');
  });

  it.each([['off', { validateMessageControlId: 'false' }], ['not written, before Mirth 3.2', { validateMessageControlId: null }]])(
    'that compares no control ID (%s) is warned about, with a queue or without', (_what, changed) => {
      const text = 'takes an answer that names another message as delivered in Mirth';
      expectWarned(sender({}, { validation: changed, queue: QUEUE }), text);
      expectWarned(sender({}, { validation: changed }), text);
    });

  it('CONN-DST-08: that lists a refusal nowhere sends it again in Mirth and not here, which a queued one is warned about', () => {
    const result = sender({}, { validation: { rejectedACKCode: '' }, queue: QUEUE });
    expect(result.holds).toEqual({});
    expectWarned(result, 'sends a message again in Mirth after the answers AR, CR; here it is an ERROR');
    expect(sender({}, { validation: { rejectedACKCode: '' } })).toMatchObject({ warnings: [], holds: {} });
    expect(sender({}, { validation: { errorACKCode: 'AE, CE' } })).toMatchObject({ warnings: [], holds: {} });
  });

  it.each(LENIENT)('CONN-DST-08: that %s is warned about, with a queue or without: the message is only an ERROR', (_what, options, text) => {
    for (const queue of [QUEUE, NO_QUEUE]) {
      const result = sender({}, { ...options, queue: withQueue(queue, options) });
      expectWarned(result, `${text} in Mirth; the message is an ERROR here`);
      expect(result.holds).toEqual({});
    }
  });

  it('that counts a commit acknowledgement as a failure holds the channel: here it is delivered', () => {
    expectHeld(sender({}, { validation: { errorACKCode: 'AE,CE,CA' } }), 'does not take the answer CA as delivered');
    expectHeld(sender({}, { validation: { successfulACKCode: 'CA' } }), 'does not take the answer AA as delivered');
  });

  it('that ignores the answer says so once', () => {
    const result = sender({ ignoreResponse: 'true', responseTimeout: '0' }, { answerType: 'RAW' });
    expect(result.warnings).toHaveLength(1);
  });

  it('that is disabled holds nothing, and its settings are still named', () => {
    const result = sender({ serverMode: 'true', overrideLocalBinding: 'true' }, { enabled: false });
    expectWarned(result, 'waits for the partner to connect in Mirth');
    expect(result.warnings).toHaveLength(1);
  });
});

describe('a Database Reader', () => {
  it('with Mirth\'s defaults imports without a warning', () => {
    expect(databaseReader()).toMatchObject({ warnings: [], holds: {} });
  });

  it('that hands over all rows of a poll as one message holds the channel', () => {
    expectHeld(databaseReader({ aggregateResults: 'true' }), 'all rows of a poll as one message');
  });

  it('names what else runs differently in one warning', () => {
    const result = databaseReader({ cacheResults: 'false', fetchSize: '50', retryCount: '9', retryInterval: '100', keepConnectionOpen: 'false' });
    expect(result.warnings).toEqual([expect.stringMatching(/cacheResults false.*fetchSize 50.*retryCount 9.*retryInterval 100.*keepConnectionOpen false/)]);
    expect(result.holds).toEqual({});
  });

  it('that caches its results, as by default, does not use its fetch size', () => {
    expect(databaseReader({ fetchSize: '50' }).warnings).toEqual([]);
  });

  it('that polls when it starts is warned about: here the first poll is one interval later', () => {
    expectWarned(databaseReader({}, { pollOnStart: 'true' }), 'polls as soon as it starts');
    expectWarned(databaseReader({}, { pollingType: 'interval', pollOnStart: null }), 'polls as soon as it starts');
    expect(databaseReader({}, { pollOnStart: null }).warnings).toEqual([]);
  });

  describe('that marks its rows (#725)', () => {
    const marking = (select: string, update: string, answer?: string): readonly string[] =>
      databaseReader({ select, update, updateMode: '3' }, {}, answer).warnings;
    const MARK = 'UPDATE t SET done = 1 WHERE id = ${id}';
    const NOTE = 'UPDATE t SET note = ${note} WHERE id = ${ID}';

    it.each([
      ['a column', 'SELECT id FROM t', MARK],
      ['a column in another case', 'SELECT o.ID, name FROM t o', MARK],
      ['what may be a column', 'SELECT * FROM t', NOTE],
      ['a name with a hyphen', 'SELECT * FROM t', 'UPDATE t SET done = 1 WHERE id = ${patient-id}'],
      ['a column that has the name of a Mirth value', 'SELECT id, created AS date FROM t', 'UPDATE t SET seen = ${date} WHERE id = ${id}'],
    ])('by %s imports without a warning', (_what, select, update) => {
      expect(marking(select, update)).toEqual([]);
    });

    it.each([
      ['PostgreSQL', '3', {}, /reads with a statement \(CALL\) that is not a query, and has an update statement that runs after each row.*the deploy refuses it. On PostgreSQL a procedure returns at most one row/],
      ['PostgreSQL', '2', {}, /runs once per poll.*the deploy refuses it. On PostgreSQL a procedure returns at most one row/],
      ['MySQL', '3', { url: 'jdbc:mysql://localhost/d' }, /runs after each row.*the deploy refuses it. Use NEVER .*, ONCE when it only returns them/],
    ] as const)('and reads with a CALL on %s says that the deploy refuses it, and what works there (update mode %s, #795)', (_database, updateMode, changed, text) => {
      expect(databaseReader({ select: 'CALL due()', update: 'UPDATE t SET done = 1', updateMode, ...changed }).warnings[0]).toMatch(text);
    });

    it('and reads with a CALL still names what the update statement cannot be filled with', () => {
      expect(databaseReader({ select: 'CALL due()', update: 'UPDATE t SET seen = ${SYSTIME}', updateMode: '3' }).warnings).toEqual([
        expect.stringContaining('the deploy refuses it'), expect.stringContaining('names ${SYSTIME} in its update statement'),
      ]);
    });

    it('and reads with a CALL is not refused where the two run together', () => {
      expect(databaseReader({ select: 'CALL due()', updateMode: '1' }).warnings).toEqual([]);
      expect(databaseReader({ select: 'CALL due()', update: 'UPDATE t SET done = 1', updateMode: '2', url: 'jdbc:mysql://localhost/d' }).warnings.join(' ')).not.toContain('the deploy refuses it');
    });

    it('by a name that is no column names it, and says what the row needs to be marked', () => {
      expect(marking('SELECT id, name FROM t WHERE note IS NULL', NOTE)).toEqual([
        expect.stringMatching(/Database Reader names \$\{note\} in its update statement, which its query does not return.*maps that scripts set.*configuration map.*a filtered one too/),
      ]);
    });

    it('says that no variable can be bound when the channel answers before it processes', () => {
      expect(marking('SELECT id FROM t', NOTE, 'Auto-generate (Before processing)')).toEqual([
        expect.stringMatching(/\$\{note\}.*answers on receipt.*no row is marked as read/),
      ]);
    });

    it('says to choose another response too, before a script variable can take the place of a name only Mirth fills', () => {
      expect(marking('SELECT * FROM t', 'UPDATE t SET seen = ${SYSTIME} WHERE id = ${id}', 'Auto-generate (Before processing)')).toEqual([
        expect.stringMatching(/names \$\{SYSTIME\}.*answers on receipt.*choose another response, then set a map variable/),
      ]);
    });

    it.each(['${message.rawData}', "${date.get('yyyy')}", '${SYSTIME}'])('by %s, which only Mirth fills, says that no row is marked', (reference) => {
      for (const select of ['SELECT id FROM t', 'SELECT * FROM t']) {
        const warnings = marking(select, `UPDATE t SET note = ${reference} WHERE id = \${id}`);
        expect(warnings).toEqual([expect.stringContaining(`names ${reference} in its update statement, which GalvaniGraph cannot fill`)]);
        expect(warnings[0]).toContain('no row is marked as read');
      }
    });

    describe('with one statement for all rows of a poll (#775)', () => {
      const once = (update: string, changed: Changes = {}): MirthConvertResult => databaseReader({ select: 'SELECT id FROM t WHERE done = 0', update, updateMode: '2', ...changed });

      it('imports as the mode that sends every row first, and names the safe one', () => {
        const result = once('UPDATE t SET done = 1 WHERE done = 0');
        expect(result.channels[0]!.sourceConnectorProperties).toMatchObject({ updateMode: 'ONCE', updateQuery: 'UPDATE t SET done = 1 WHERE done = 0' });
        expect(result).toMatchObject({ holds: {}, warnings: [
          expect.stringMatching(/marks all rows of a poll with one statement.*query did not return is never sent\. Unlike in Mirth.*ON_SUCCESS/),
          expect.stringMatching(/sends a row again when a column of its query changes.*leave the columns it writes out/),
        ] });
      });

      it('says that MySQL marks a row that changes meanwhile too', () => {
        expect(once('UPDATE t SET done = 1', { url: 'jdbc:mysql://localhost/d?useSSL=false' }).warnings).toContainEqual(expect.stringContaining('never sent, and so is one that is added, changed or falls due while the poll runs.'));
      });

      it('says that MySQL gives all rows at once, and what to do with very many', () => {
        const memory = expect.stringMatching(/reads all rows of a poll into memory at once.*work them off.*LIMIT/);
        expect(once('UPDATE t SET done = 1', { url: 'jdbc:mysql://localhost/d?useSSL=false' }).warnings).toContainEqual(memory);
        expect(once('UPDATE t SET done = 1').warnings).not.toContainEqual(memory);
      });

      it('says that the deploy refuses a name in it, a column too', () => {
        expect(once('UPDATE t SET note = ${note} WHERE id = ${id}').warnings).toContainEqual(expect.stringMatching(/names \$\{note\}, \$\{id\} in an update statement that runs once.*the deploy refuses it/));
      });

      it('says that the deploy refuses a query that skips locked rows', () => {
        const refused = expect.stringMatching(/SKIP LOCKED.*the deploy refuses it/i);
        expect(once('UPDATE t SET done = 1', { select: 'SELECT id FROM t FOR UPDATE SKIP LOCKED' }).warnings).toContainEqual(refused);
        expect(once('UPDATE t SET done = 1', { select: "SELECT id, 'skip locked' AS note FROM t" }).warnings).not.toContainEqual(refused);
      });

      it('does not speak of a most, which that mode does not have', () => {
        const warnings = once('UPDATE t SET done = 1', { retryCount: '9' }).warnings;
        expect(warnings.find((w) => w.includes('retryCount 9'))).not.toContain('at most');
      });
    });

    it('says nothing of a statement that never runs', () => {
      expect(databaseReader({ select: 'SELECT id FROM t', update: NOTE, updateMode: '1' }).warnings).toEqual([]);
    });
  });
});

describe('a data type setting', () => {
  const strip = '<serializationProperties><stripNamespaces>true</stripNamespaces></serializationProperties>';
  const source = (steps: string): MirthConvertResult => convertChannel({ ...CHANNEL_READER, transformer: steps });
  const withStep = (steps: string): string => steps.replace('<elements/>', STEP);

  it('that strips XML namespaces holds the channel, whether a transformer runs or not', () => {
    expectHeld(source(withStep(transformer('XML', strip))), 'takes the namespace definitions out of the XML');
    expectHeld(source(transformer('XML', strip)), 'takes the namespace definitions out of the XML');
    expect(source(transformer('XML'))).toMatchObject({ warnings: [], holds: {} });
  });

  it('that writes another segment separator holds the channel, whether a transformer runs or not', () => {
    const separator = '<deserializationProperties><segmentDelimiter>\\n</segmentDelimiter></deserializationProperties>';
    expectHeld(source(withStep(transformer('HL7V2', '', separator))), 'ends its HL7 segments with \\n');
    expectHeld(source(transformer('HL7V2', '', separator)), 'ends its HL7 segments with \\n');
  });

  it('that reads HL7 another way is named', () => {
    const settings = '<serializationProperties><handleRepetitions>false</handleRepetitions><handleSubcomponents>false</handleSubcomponents><useStrictValidation>true</useStrictValidation></serializationProperties>';
    expectWarned(source(withStep(transformer('HL7V2', settings))), '(handleRepetitions false, handleSubcomponents false)');
    expect(source(transformer('HL7V2', settings)).warnings).toEqual([]);
  });

  it('that has Mirth\'s strict parser refuse a message is named, with no transformer too', () => {
    const strict = (group: string): string => `<${group}><handleRepetitions>false</handleRepetitions><useStrictParser>true</useStrictParser><useStrictValidation>true</useStrictValidation></${group}>`;
    expectWarned(source(transformer('HL7V2', strict('serializationProperties'))), '(useStrictParser true, useStrictValidation true)');
    expectWarned(source(transformer('HL7V2', '', strict('deserializationProperties'))), 'useStrictParser true for the message it makes');
  });

  it('of a destination is held for that destination', () => {
    const result = convertChannel(CHANNEL_READER, {
      transport: 'File Writer', className: 'file.FileDispatcherProperties', transformer: withStep(transformer('XML', strip)),
      properties: `${NO_QUEUE}<scheme>FILE</scheme><host>/out</host><outputPattern>\${message.messageId}.xml</outputPattern><charsetEncoding>UTF-8</charsetEncoding>`,
    });
    expectHeld(result, 'the transformer of "Out" takes the namespace definitions out of the XML');
  });
});
