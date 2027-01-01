// Fake API for `pnpm shots`. No real PHI: every name, id and message here is made up.
//
// `route(pathname, search, method)` returns the `data` for the standard
// { success: true, data } envelope, or `undefined` for an empty list (`null` stays null). Add a
// branch here when a page needs data it doesn't get yet.

import { PERMISSIONS } from '../../packages/core-models/dist/index.js';

const NOW = Date.parse('2026-10-26T14:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

const CHANNELS = [
  ['c1', 'ADT Inbound - Epic', 'TCP_MLLP', 'HL7V2', 'HL7V2', 'STARTED', 48211, 12, 48190, 9, 0],
  ['c2', 'ORU Results to EHR', 'TCP_MLLP', 'HL7V2', 'HL7V2', 'STARTED', 19034, 0, 19002, 32, 4],
  ['c3', 'Lab Orders (ORM) - Sunquest', 'TCP_MLLP', 'HL7V2', 'HL7V2', 'PAUSED', 7420, 3, 7398, 0, 19],
  ['c4', 'FHIR Patient Sync', 'HTTP', 'JSON', 'FHIR', 'STARTED', 3311, 0, 3311, 0, 0],
  ['c5', 'Radiology Reports to PACS', 'DICOM', 'DICOM', 'HL7V2', 'STOPPED', 0, 0, 0, 0, 0],
  ['c6', 'Nightly Billing Export (file drop with a long name)', 'FILE', 'DELIMITED', 'XML', 'STARTED', 512, 40, 470, 2, 0],
  ['c7', 'Pharmacy RDE Feed', 'TCP_MLLP', 'HL7V2', 'HL7V2', 'UNDEPLOYED', 0, 0, 0, 0, 0],
];

const stats = CHANNELS.map(([id, name, src, inT, outT, , received, filtered, sent, errored, queued], i) => ({
  channelId: id, channelName: name, enabled: true, sourceConnectorType: src,
  inboundDataType: inT, outboundDataType: outT, revision: 3 + i, updatedAt: ago(60 * (i + 1)),
  received, filtered, sent, errored, queued,
}));

const status = CHANNELS.map(([channelId, , , , , state]) => ({ channelId, state }));

const tags = [
  { id: 't1', name: 'production', color: '#2e7d32', assignmentCount: 4 },
  { id: 't2', name: 'lab', color: '#f9a825', assignmentCount: 2 },
  { id: 't3', name: 'critical-path', color: '#c62828', assignmentCount: 2 },
  { id: 't4', name: 'untagged-colour', color: null, assignmentCount: 0 },
];

const groups = [
  { id: 'g1', name: 'Clinical', description: 'ADT, results and orders', revision: 2, memberCount: 3, givesAccess: true, createdAt: ago(9000), updatedAt: ago(600) },
  { id: 'g2', name: 'Imaging', description: 'Orders to the RIS and studies from the scanners. Ask the imaging integration team before you stop a channel here: the night shift has no other way to send orders.', revision: 1, memberCount: 1, createdAt: ago(9000), updatedAt: ago(900) },
  { id: 'g3', name: 'Retired', description: null, revision: 1, memberCount: 0, createdAt: ago(9000), updatedAt: ago(900) },
];

const channelDetail = {
  id: 'c1', name: 'ADT Inbound - Epic', description: 'Admissions, discharges and transfers from Epic.',
  enabled: true, revision: 3, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', sourceConnectorType: 'TCP_MLLP',
  createdAt: ago(90000), updatedAt: ago(60), responseMode: 'AUTO_AFTER_DESTINATIONS', responseConnectorName: null,
  initialState: 'STARTED', messageStorageMode: 'DEVELOPMENT', encryptData: false, removeContentOnCompletion: false,
  removeAttachmentsOnCompletion: false, pruningEnabled: true, pruningMaxAgeDays: 30, pruningArchiveEnabled: false,
  scriptTimeoutSeconds: 30, sourceConnectorProperties: { host: '0.0.0.0', port: 6661 },
  scripts: [
    { scriptType: 'DEPLOY', script: "// Warm the facility lookup before the first message\nconst facilities = getCollection('facilities');\nlogger.info('ADT channel deployed');\n", language: 'TYPESCRIPT' },
    { scriptType: 'PREPROCESSOR', script: '// Strip a trailing segment terminator some senders add\nreturn rawData.replace(/\\r+$/, "");\n', language: 'JAVASCRIPT' },
  ],
  destinations: [
    { id: 'd1', metaDataId: 1, name: 'To EHR', enabled: true, connectorType: 'TCP_MLLP', properties: { host: 'ehr.example.test', port: 7001 },
      queueMode: 'ON_FAILURE', retryCount: 3, retryIntervalMs: 10000, rotateQueue: false, queueThreadCount: 1, waitForPrevious: false },
  ],
  metadataColumns: [
    { name: 'ACCESSION', dataType: 'STRING', mappingExpression: 'accession' },
    { name: 'MRN', dataType: 'STRING', mappingExpression: 'mrn' },
    { name: 'STAT', dataType: 'BOOLEAN', mappingExpression: null },
  ],
  tags: [tags[0]],
  filters: [{ connectorId: null, rules: [
    { enabled: true, name: 'Only inpatient ADT', operator: 'AND', type: 'JAVASCRIPT', script: "const hl7 = parseHL7(rawData);\nreturn hl7.get('PV1.2') === 'I';\n", language: 'TYPESCRIPT' },
  ] }],
  transformers: [{ connectorId: null, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', inboundProperties: {}, outboundProperties: {}, steps: [
    { enabled: true, name: 'Normalize MRN', type: 'JAVASCRIPT', script: "const hl7 = parseHL7(rawData);\nconst mrn = hl7.get('PID.3.1') ?? '';\nchannelMap['mrn'] = mrn.padStart(10, '0');\n", language: 'TYPESCRIPT' },
    { enabled: true, name: 'Ordering facility', type: 'MAPPER', script: null, sourceField: 'ORC.21.1', targetField: 'facility', targetMap: 'CHANNEL', defaultValue: 'MAIN', replacements: [{ pattern: '\\s+', replacement: ' ' }] },
  ] }, {
    connectorId: 'd1', inboundDataType: 'HL7V2', outboundDataType: 'HL7V2',
    outboundTemplate: 'MSH|^~\\&|GALVANI|HUB|EHR|MAIN|||ADT^A08||P|2.5\rEVN|A08\rPID|1||||',
    steps: [{ enabled: true, name: 'Patient', type: 'JAVASCRIPT', script: "tmp.set('MSH.10', msg.get('MSH.10') ?? '');\ntmp.set('PID.3', msg.get('PID.3') ?? '');\n", language: 'TYPESCRIPT' },
      { enabled: true, name: 'Last name', type: 'MESSAGE_BUILDER', script: null, sourceField: 'PID.5.1', targetField: 'PID.5.1', targetMap: null, defaultValue: 'UNKNOWN', replacements: null }],
  }],
};

const revisions = [3, 2, 1].map((revision) => ({
  id: `r${String(revision)}`, channelId: 'c1', revision, userId: 'u1',
  comment: ['Initial version', 'Pad MRN to 10 digits', 'Inpatient filter'][revision - 1], createdAt: ago((4 - revision) * 900),
}));
function revisionDetail(revision) {
  const pad = revision >= 2 ? "channelMap['mrn'] = mrn.padStart(10, '0');" : "channelMap['mrn'] = mrn;";
  return {
    ...revisions[3 - revision],
    snapshot: {
      name: channelDetail.name, revision, inboundDataType: 'HL7V2', enabled: true,
      transformer: { steps: [{ name: 'Normalize MRN', script: `const mrn = parseHL7(rawData).get('PID.3.1') ?? '';\n${pad}` }] },
      filter: revision >= 3 ? { rules: [{ name: 'Only inpatient ADT', script: "return parseHL7(rawData).get('PV1.2') === 'I';" }] } : { rules: [] },
    },
  };
}

const queueChannelDetail = {
  ...channelDetail,
  id: 'c8', name: 'Lab Results via Kafka', sourceConnectorType: 'KAFKA',
  sourceConnectorProperties: {
    brokers: 'kafka-1.example.test:9093,kafka-2.example.test:9093', clientId: 'galvanigraph', topic: 'lab.results.v1',
    groupId: 'galvanigraph-lab-results', startFrom: 'EARLIEST', saslMechanism: 'SCRAM-SHA-512', saslUsername: 'svc-galvanigraph',
    saslPassword: 'example', useTls: true, tls: { caCertId: '', clientCertId: '', rejectUnauthorized: true },
  },
  destinations: [{
    ...channelDetail.destinations[0], name: 'To RabbitMQ', connectorType: 'AMQP',
    properties: {
      host: 'rabbit.example.test', port: 5671, vhost: '/clinical', username: 'galvanigraph', password: 'example',
      useTls: true, tls: { caCertId: '', clientCertId: '', rejectUnauthorized: true },
      exchange: 'hl7', routingKey: 'oru.${sendingFacility}', headers: { source: 'galvanigraph' }, contentType: 'application/hl7-v2',
    },
  }],
};

/** Mail in and out, each on a server with a certificate of a private CA (#823). */
const mailDetail = {
  ...channelDetail,
  id: 'c11', name: 'Results by Email', sourceConnectorType: 'EMAIL',
  sourceConnectorProperties: {
    host: 'imap.hospital.example', port: 143, secure: false, requireTLS: true, tls: { caCertId: '' }, username: 'lab-inbox', password: 'example',
    protocol: 'IMAP', folder: 'INBOX', pollingIntervalMs: 60000, postAction: 'MARK_READ', moveToFolder: '', subjectFilter: '',
  },
  destinations: [{
    ...channelDetail.destinations[0], name: 'To the ward', connectorType: 'SMTP',
    properties: {
      host: 'smtp.hospital.example', port: 587, secure: false, requireTLS: true, tls: { caCertId: '' }, authUser: 'galvanigraph', authPass: 'example',
      from: 'lab@hospital.example', to: 'ward@hospital.example', cc: '', bcc: '', subject: 'Result', bodyTemplate: '${msg}', contentType: 'text/plain', attachContent: false, attachments: [],
    },
  }],
};

/** A JavaScript source and destination, for their script editors (#200). */
const scriptedDetail = {
  ...channelDetail,
  id: 'c9', name: 'Bed Census Poll', sourceConnectorType: 'JAVASCRIPT', responseMode: 'DESTINATION', responseConnectorName: 'To Census API',
  sourceConnectorProperties: {
    script: "// Poll the bed board and send one message per changed bed\nconst beds = await getCollection('beds').find({ changed: true });\nreturn beds.map((b) => JSON.stringify(b));",
    scriptLanguage: 'TYPESCRIPT', pollingIntervalMs: 60000,
  },
  destinations: [{
    ...channelDetail.destinations[0], name: 'To Census API', connectorType: 'JAVASCRIPT',
    properties: {
      script: "const res = await httpFetch('https://census.example.test/beds', { method: 'POST', body: connectorMessage.content });\nreturn String(res.status);",
      scriptLanguage: 'TYPESCRIPT',
    },
  }],
};

/** A Database source that marks all rows of a poll at once (#775). */
const databaseSourceDetail = {
  ...channelDetail,
  id: 'c10', name: 'Orders from the LIS', inboundDataType: 'JSON', sourceConnectorType: 'DATABASE',
  sourceConnectorProperties: {
    vendor: 'sqlserver', host: 'lis-db.example.test\\LIS', port: 1433, database: 'lis', username: 'galvanigraph', password: '', tls: true, serverPublicKey: '',
    selectQuery: 'SELECT id, mrn, code FROM orders WHERE sent = 0 ORDER BY id', updateQuery: 'UPDATE orders SET sent = 1 WHERE sent = 0', updateMode: 'ONCE',
    pollingIntervalMs: 60000, rowFormat: 'JSON',
  },
};

/** An HTTP source that keeps binary bodies (#335), to an HTTP and a FHIR destination (#561). */
const httpDetail = {
  ...channelDetail,
  id: 'c4', name: 'FHIR Patient Sync', inboundDataType: 'JSON', outboundDataType: 'FHIR', sourceConnectorType: 'HTTP', responseMode: 'NONE',
  sourceConnectorProperties: {
    host: '0.0.0.0', port: 8080, path: '/fhir/patient', matchSubpaths: true, method: ['GET', 'POST', 'DELETE'], responseStatusCode: '${status}', responseContentType: 'application/json',
    responseHeaders: { Location: '/fhir/patient/${id}' }, responseHeadersVariable: 'replyHeaders',
    errorStatusCode: 500, maxBodyBytes: 52428800, bodyCharset: 'utf-8', binaryContentTypes: 'application/pdf|image/.*', readForms: true, auth: { type: 'DIGEST', username: 'lab', password: 'not-a-real-one', realm: 'Lab results', algorithm: 'MD5' }, scheme: 'HTTP', tls: { serverCertId: '', caCertId: '', requireClientCert: false },
  },
  destinations: [
    { ...channelDetail.destinations[0], name: 'To Partner API', connectorType: 'HTTP',
      properties: { url: 'http://api.example.test/in', method: 'POST', headers: {}, parameters: { site: '${site}' }, auth: { type: 'OAUTH2', endpoint: 'https://login.example.test/oauth2/token', clientId: 'galvanigraph', clientSecret: 'not-a-real-one', scope: 'results.write', clientAuth: 'HEADER' }, contentType: 'application/json', responseTimeout: 30000, maxResponseBytes: 52428800, acceptedStatusCodes: '404, 409', binary: false, formParts: [{ name: 'mrn', content: '${mrn}' }, { name: 'report', filename: 'report-${messageId}.pdf', contentType: 'application/pdf', base64: true, content: '${msg}' }], responseBinaryContentTypes: 'application/pdf', scheme: 'HTTP', tls: { caCertId: '', clientCertId: '', rejectUnauthorized: true } } },
    { ...channelDetail.destinations[0], id: 'd2', metaDataId: 2, name: 'To FHIR Store', connectorType: 'FHIR',
      properties: { baseUrl: 'https://fhir.example.test/r4', resourceType: 'Patient', method: 'POST', authType: 'NONE', format: 'json', timeout: 30000, maxResponseBytes: 52428800, headers: {} } },
  ],
};

/** A DICOM Listener forwarding to a PACS, for the DICOM connector forms (#154, #313). */
const dicomDetail = {
  ...channelDetail,
  id: 'c5', name: 'Radiology Reports to PACS', inboundDataType: 'DICOM', outboundDataType: 'DICOM', sourceConnectorType: 'DICOM',
  sourceConnectorProperties: {
    port: 11112, storageDir: '/srv/galvanigraph/files/dicom/in', aeTitle: 'RAD_ROUTER', connectionTimeoutMs: 10000,
    dispatchMode: 'PER_FILE', postAction: 'MOVE', moveToDirectory: '/srv/galvanigraph/files/dicom/sent',
  },
  destinations: [{
    ...channelDetail.destinations[0], name: 'To PACS', connectorType: 'DICOM',
    properties: { host: 'pacs.example.test', port: 104, calledAETitle: 'PACS', callingAETitle: 'RAD_ROUTER', maxRetries: 3, retryDelayMs: 1000, timeoutMs: 30000 },
    queueMode: 'ON_FAILURE', retryCount: 0, retryIntervalMs: 10000,
  }],
};

/** Files to a pharmacy partner over SFTP (#412). */
const sftpDetail = {
  ...channelDetail,
  id: 'c7', name: 'Pharmacy RDE Feed',
  destinations: [{
    ...channelDetail.destinations[0], name: 'To Pharmacy', connectorType: 'SFTP',
    properties: {
      host: 'sftp.example.test', port: 22, username: 'galvanigraph', password: 'example', privateKey: '', passphrase: '',
      remoteDirectory: '/inbound/rde', fileNameTemplate: '${messageId}.hl7', tempFileEnabled: true, appendMode: false,
      strictHostKey: true, hostKey: 'AAAAC3NzaC1lZDI1NTE5AAAAIExample',
    },
  }],
};

// A Delimited file drop written to a partner's MySQL: shows the Delimited
// settings and the database type.
const billingDetail = {
  ...channelDetail,
  id: 'c6', name: 'Nightly Billing Export (file drop with a long name)', description: 'Billing rows from the nightly CSV into the partner MySQL.\n\nImported disabled from Mirth:\n- its source polls on a schedule (time of day or cron) and would poll at an interval here\n- its source transformer has the step "Payer" (Mapper), which GalvaniGraph cannot run: its mapping uses lookupPayer, which GalvaniGraph does not have or cannot check\nEnable it once you have decided how it should run here.',
  inboundDataType: 'DELIMITED', outboundDataType: 'XML', sourceConnectorType: 'FILE',
  sourceConnectorProperties: { directory: '/data/billing', fileFilter: '*.csv', pollingIntervalMs: 60000 },
  destinations: [
    { id: 'd6', metaDataId: 1, name: 'Partner billing DB', enabled: true, connectorType: 'DATABASE',
      properties: { vendor: 'mysql', host: 'billing-db.example.test', port: 3306, database: 'billing', username: 'galvanigraph', password: '', tls: false,
        serverPublicKey: '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBExample\n-----END PUBLIC KEY-----',
        query: 'INSERT INTO charges (mrn, code, amount) VALUES (${mrn}, ${code}, ${amount})', useTransaction: true, returnGeneratedKeys: false },
      queueMode: 'ON_FAILURE', retryCount: 3, retryIntervalMs: 10000, rotateQueue: false, queueThreadCount: 1, waitForPrevious: false },
  ],
  transformers: [{
    id: 'x6', connectorId: null, inboundDataType: 'DELIMITED', outboundDataType: 'XML', inboundTemplate: null, outboundTemplate: null,
    inboundProperties: { delimited: { columnDelimiter: '|', recordDelimiter: '\r\n', columnNames: ['mrn', 'code', 'amount', 'posted'] } },
    outboundProperties: {}, steps: [],
  }],
};

// Two steps as the import makes them of Mirth's (#819): one to check, one with a piece to write.
const DRAFT_TO_CHECK = [
  '// MIRTH DRAFT: made from the Mirth script below, and not in use until someone has checked and accepted it.',
  '// What differs from Mirth:',
  '// - PID.3.1, PID.7.1, OBX.8.1, OBX.5.1: where the field or its segment is there more than once, or has subcomponents, Mirth has the XML of all of it, and this the first text that is not blank',
  '// - $c(\'results\'): Mirth writes a number from a map with its decimals, as 1.0, and GalvaniGraph as 1',
  '// - OBX.5.1: Mirth fails the message when it is there more than once, and this writes the first',
  'var obx;',
  'var pid /* msg[\'PID\'], written out where it is used */;',
  '$c(\'mrn\', (msg.find(\'PID.3.1\') ?? \'\').trim());',
  '$c(\'born\', Dates.convert((msg.find(\'PID.7.1\') ?? \'\').trim(), \'yyyyMMdd\', \'MM/dd/yyyy\', { ignoreRest: true }));',
  '$c(\'results\', msg.segments(\'OBX\').length);',
  'msg.segments(\'ZBD\').forEach((segment) => segment.remove());',
  '',
  'for (obx of msg.segments(\'OBX\')) {',
  '\tif ((obx.find(\'OBX.8.1\') ?? \'\').trim() == \'H\') {',
  '\t\tobx.set(\'OBX.5.1\', \'*\' + (obx.find(\'OBX.5.1\') ?? \'\').trim());',
  '\t}',
  '}',
  '// The script in Mirth:',
  '//| var pid = msg[\'PID\'];',
  '//| channelMap.put(\'mrn\', pid[\'PID.3\'][\'PID.3.1\'].toString());',
  '//| channelMap.put(\'born\', DateUtil.convertDate(\'yyyyMMdd\', \'MM/dd/yyyy\', pid[\'PID.7\'][\'PID.7.1\'].toString()));',
  '//| channelMap.put(\'results\', msg[\'OBX\'].length());',
  '//| delete msg[\'ZBD\'];',
  '//|',
  '//| for each (obx in msg[\'OBX\']) {',
  '//| \tif (obx[\'OBX.8\'][\'OBX.8.1\'].toString() == \'H\') {',
  '//| \t\tobx[\'OBX.5\'][\'OBX.5.1\'] = \'*\' + obx[\'OBX.5\'][\'OBX.5.1\'].toString();',
  '//| \t}',
  '//| }',
].join('\n');

const DRAFT_TO_WRITE = [
  '// MIRTH DRAFT: made from the Mirth script below, and not in use until someone has checked and accepted it.',
  '// What differs from Mirth:',
  '// - OBX.6.1: where the field or its segment is there more than once, or has subcomponents, Mirth has the XML of all of it, and this the first text that is not blank',
  '// - OBX.6.1: Mirth fails the message when it is there more than once, and this writes the first',
  'var seg;',
  'var units = notConverted(\'new Packages.com.example.UnitTable()\', \'a Java class: use JavaScript, or Dates, Base64, Hex, Hash and newUUID\');',
  'for (seg of msg.segments(\'OBX\')) {',
  '\tseg.set(\'OBX.6.1\', units.lookup((seg.find(\'OBX.6.1\') ?? \'\').trim()));',
  '}',
  '// The script in Mirth:',
  '//| var units = new Packages.com.example.UnitTable();',
  '//| for each (seg in msg[\'OBX\']) {',
  '//| \tseg[\'OBX.6\'][\'OBX.6.1\'] = units.lookup(seg[\'OBX.6\'][\'OBX.6.1\'].toString());',
  '//| }',
].join('\n');

const mirthDetail = {
  ...channelDetail,
  id: 'c12', name: 'Lab Results from Mirth', enabled: false,
  transformers: [{
    id: 'x8', connectorId: null, inboundDataType: 'HL7V2', outboundDataType: 'HL7V2', inboundTemplate: null, outboundTemplate: null,
    inboundProperties: {}, outboundProperties: {},
    steps: [['s81', 'Demographics', DRAFT_TO_CHECK], ['s82', 'Units', DRAFT_TO_WRITE]].map(([id, name, script], sequenceNumber) => ({
      id, sequenceNumber, enabled: true, name, type: 'JAVASCRIPT', script, language: 'JAVASCRIPT', sourceField: null, targetField: null, defaultValue: null, targetMap: null, replacements: null,
    })),
  }],
};

const messages = Array.from({ length: 14 }, (_, i) => ({
  messageId: 48211 - i, correlationId: `corr-${String(48211 - i)}`, receivedAt: ago(i * 3 + 1), processed: true,
  processedAt: ago(i * 3), metaData: i % 6 === 4 ? {} : { MRN: String(4821193 + i * 137), ACCESSION: `ACC-2026-${String(5510 - i)}`, STAT: i % 4 === 0 },
  connectors: [
    { metaDataId: 0, connectorName: 'Source', status: i % 5 === 3 ? 'FILTERED' : 'TRANSFORMED', sendAttempts: 0 },
    { metaDataId: 1, connectorName: 'To EHR', status: i % 7 === 2 ? 'ERROR' : 'SENT', sendAttempts: i % 7 === 2 ? 3 : 1 },
  ],
}));

const STORED_ANSWER = {
  response: 'MSH|^~\\&|EHR|HOSP|ADT|HOSP|20261223091400||ACK^A08|ACK48210|P|2.5\rMSA|AA|48210|Reg\u{FFFD} par M\u{FFFD}lanie',
  responseError: "The answer could not be read as it was sent: it is not valid in the connector's charset, utf8. Bytes that could not be read are U+FFFD.",
  responseTransformed: 'MSH|^~\\&|EHR|HOSP|ADT|HOSP|20261223091400||ACK^A08|ACK48210|P|2.5\rMSA|AA|48210|Accepted by the EHR',
};

const HL7_RAW = [
  'MSH|^~\\&|LAB|NORTH|EHR|HOSP|20261223091400||ORU^R01^ORU_R01|LAB48211|P|2.5.1|||AL|NE',
  'PID|1||4821193^^^NORTH&2.16.840.1.113883.19.4&ISO^MR~900441^^^HOSP^PI||TESTPATIENT^ALEX^Q^^MX||19840511|U|||100 EXAMPLE ST&EXAMPLE ST^APT 4^SPRINGFIELD^ZZ^00000||^PRN^PH^^1^555^0100',
  'PV1|1|I|ICU^7B^2^NORTH||||1234^EXAMPLE^DOCTOR^^^DR',
  'OBR|1|ORD448^EHR|LAB48211^LAB|57021-8^CBC W Auto Differential^LN|||20261223081000',
  'OBX|1|NM|718-7^Hemoglobin^LN||9.1|g/dL|13.0-17.0|L|||F',
  'OBX|2|TX|8251-1^Comment^LN||Low since last visit.\\.br\\Repeat \\T\\ confirm \\H\\before\\N\\ transfusion.||||||F',
  `OBX|3|ED|PDF^Report||^AP^PDF^Base64^${'JVBERi0xLjcK'.repeat(4000)}||||||F`,
  'ZLB|ANALYZER 4^Bench B|OK',
].join('\r');

/** What a transformer could make of it: a comment is gone, the results are numbered again, and a segment is new. */
const HL7_TRANSFORMED = HL7_RAW.split('\r').filter((s) => !s.startsWith('OBX|2')).join('\r')
  .replace('OBX|3|', 'OBX|2|').replace('|NORTH|EHR|', '|NORTH|EHR_PROD|').replace('^MR~900441^^^HOSP^PI', '^MR').replace('TESTPATIENT^ALEX^Q', 'TESTPATIENT^ALEX')
  .replace('g/dL|13.0-17.0|', 'g/L|130-170|').replace('||9.1|', '||91|').replace('ANALYZER 4^Bench B', 'ANALYZER 4 ^Bench B') + '\rZDS|1.2.840.113619.2.55.3.604688119^NORTH';

const SCRIPT_LOG = JSON.stringify({
  runsLeftOut: 0,
  runs: [
    { script: 'Source filter', leftOut: 0, lines: [{ level: 'INFO', time: ago(3), text: 'ADT^A08 for MRN 4821193 accepted' }] },
    {
      script: 'Source transformer', leftOut: 37, lines: [
        { level: 'DEBUG', time: ago(3), text: 'PID-3 has 2 repetitions' },
        { level: 'WARN', time: ago(3), text: 'No assigning authority in PID-3.4, using the sending facility' },
        { level: 'ERROR', time: ago(3), text: 'Lookup table "units" has no entry for "ICU-7B"; the location is sent as received, so the receiving system has to map it' },
      ],
    },
  ],
});

const traffic = messages.map((m, i) => ({
  messageId: m.messageId, channelId: CHANNELS[i % 4][0], channelName: CHANNELS[i % 4][1], channelDeleted: i % 4 === 2, receivedAt: m.receivedAt,
  processed: true, status: m.connectors[1].status, connectorName: 'To EHR',
}));

const users = [
  ['u1', 'admin', 'Avery', 'Nguyen', 'admin', true, 2],
  ['u2', 'jmorales', 'Jordan', 'Morales', 'deployer', true, 180],
  ['u3', 'kpatel', 'Kiran', 'Patel', 'developer', true, 4000],
  ['u4', 'svc-monitor', null, null, 'viewer', false, null],
].map(([id, username, firstName, lastName, role, enabled, lastLogin]) => ({
  id, username, email: `${username}@example.test`, firstName, lastName, role, enabled, hasPassword: id !== 'u4',
  lastLoginAt: lastLogin === null ? null : ago(lastLogin), createdAt: ago(200000),
}));

// Single sign-on (D-633).
const ISSUER = 'https://login.microsoftonline.com/3f2a7c10-0000-4000-8000-00000000d633/v2.0';
const singleSignOn = {
  enabled: true, label: 'Sign in with your hospital account', issuer: ISSUER, clientId: '7d1c5e2a-0000-4000-8000-00000000c1d1',
  allowedDomains: ['hospital.example'], askEachTime: true, hasClientSecret: true, redirectUri: 'https://galvanigraph.hospital.example/api/v1/auth/oidc/callback',
};
const identities = [{ id: 'l1', issuer: ISSUER, subject: '0b9e4d71-0000-4000-8000-0000000000a1', linkedBy: 'admin', createdAt: ago(9000) }];

// A user's access (D-310).
const assignments = [
  { id: 'a1', roleId: 'r7', roleName: 'viewer', groupIds: null, expiresAt: null, reason: null, live: true, createdAt: ago(90000) },
  { id: 'a2', roleId: 'r8', roleName: 'Lab analyst', groupIds: ['g1'], expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(), reason: 'On call, INC-4411', live: true, createdAt: ago(120) },
  { id: 'a3', roleId: 'r2', roleName: 'channel-deployer', groupIds: ['g2'], expiresAt: ago(3000), reason: null, live: false, createdAt: ago(9000) },
];

// Who can access a channel (D-310).
const channelAccess = {
  asOf: null,
  people: [
    { userId: 'u1', username: 'admin', permissions: ['channels:deploy', 'channels:read', 'channels:write', 'messages:read'], through: [{ role: 'admin', permissions: ['channels:deploy', 'channels:read', 'channels:write', 'messages:read'], groupIds: null, expiresAt: null }] },
    { userId: 'u3', username: 'kpatel', permissions: ['channels:read', 'messages:read', 'messages:reprocess'], through: [{ role: 'Lab analyst', permissions: ['channels:read', 'messages:read', 'messages:reprocess'], groupIds: ['g1'], expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString() }] },
  ],
  throughCode: [{ userId: 'u1', username: 'admin' }, { userId: 'u2', username: 'jmorales' }],
  throughSharedData: [{ userId: 'u1', username: 'admin' }],
};

// Roles (D-310). The server sends the locked admin role with every permission.
const ALL_PERMS = Object.values(PERMISSIONS);
const VIEWER_PERMS = ['channels:read', 'messages:read', 'code_templates:read', 'alerts:read', 'events:read', 'resources:read', 'collections:read', 'datasources:read'];
const DEVELOPER_PERMS = [...VIEWER_PERMS, 'channels:write', 'code_templates:write', 'resources:write', 'collections:write', 'global_scripts:read', 'global_map:read', 'config_map:read'];
const DEPLOYER_PERMS = [...DEVELOPER_PERMS, 'channels:deploy', 'messages:reprocess', 'code_templates:delete', 'alerts:write', 'alerts:delete', 'resources:delete', 'collections:delete', 'datasources:write', 'datasources:delete', 'system:info'];
const CHANNEL_ONLY = (list) => list.filter((p) => !['collections:read', 'collections:write', 'collections:delete', 'global_map:read', 'config_map:read', 'system:info', 'resources:write', 'resources:delete', 'datasources:write', 'datasources:delete', 'alerts:write', 'alerts:delete'].includes(p));
const DAY = 86_400_000;
const apiKey = (id, name, over) => ({
  id, name, description: '', permissions: ['channels:read'], groupIds: null, status: 'active',
  expiresAt: new Date(Date.now() + 90 * DAY).toISOString(), reason: null, issuedBy: { id: 'u1', username: 'admin' },
  revokedAt: null, revokeReason: null, lastUsedAt: new Date(Date.now() - 3600_000).toISOString(), lastUsedIp: '10.0.0.12',
  createdAt: new Date(Date.now() - 30 * DAY).toISOString(), previousSecretUntil: null, ...over,
});
const apiKeys = [
  apiKey('k1', 'Lab results feed', { permissions: ['channels:read', 'messages:read'], groupIds: ['g1'] }),
  apiKey('k2', 'CI deploys', { permissions: ['channels:deploy', 'channels:read'], issuedBy: { id: 'u3', username: 'kpatel' }, previousSecretUntil: new Date(Date.now() + 5 * DAY).toISOString() }),
  apiKey('k5', 'Cardiology results to the regional warehouse', { permissions: ['channels:read', 'messages:read', 'messages:reprocess'], groupIds: ['g1', 'g2'], issuedBy: { id: 'u3', username: 'kpatel' }, lastUsedAt: null }),
  apiKey('k3', 'Old billing export', { status: 'revoked', revokedAt: new Date(Date.now() - 2 * DAY).toISOString(), revokeReason: 'Leaked in a build log', lastUsedAt: null }),
  apiKey('k4', 'Nightly extract', { status: 'disabled', permissions: ['messages:read'], reason: 'Nightly warehouse load' }),
];

const roles = [
  ['r1', 'admin', 'Every permission on every channel. Locked.', true, true, ALL_PERMS, 1],
  ['r2', 'channel-deployer', 'Deployer without the permissions limited to all-channel assignments, for an assignment scoped to channel groups.', true, false, CHANNEL_ONLY(DEPLOYER_PERMS), 0],
  ['r3', 'channel-developer', 'Developer without the permissions limited to all-channel assignments, for an assignment scoped to channel groups.', true, false, CHANNEL_ONLY(DEVELOPER_PERMS), 0],
  ['r4', 'channel-viewer', 'Viewer without the reads that reach every channel, for an assignment scoped to channel groups.', true, false, CHANNEL_ONLY(VIEWER_PERMS), 0],
  ['r5', 'deployer', 'Builds, deploys and runs channels, and manages the shared areas they use.', true, false, DEPLOYER_PERMS, 1],
  ['r6', 'developer', 'Builds channels and code templates; cannot deploy.', true, false, DEVELOPER_PERMS, 1],
  ['r8', 'Lab analyst', 'Reads lab messages and reprocesses failed results.', false, false, ['channels:read', 'messages:read', 'messages:reprocess', 'events:read'], 6],
  ['r7', 'viewer', 'Reads channels, messages and settings; changes nothing.', true, false, VIEWER_PERMS, 1],
].map(([id, name, description, builtIn, admin, permissions, holders]) => ({
  id, name, description, builtIn, admin, permissions, holders, createdAt: ago(200000), updatedAt: ago(3000),
}));

const alertFailures = [{ actionId: 'aa1', at: ago(25), attempts: 4, error: 'connect ECONNREFUSED: the mail server at mail.example.test did not answer' }];

const alerts = [
  ['a1', 'Channel errors', 'Any errored message on a production channel', true, 'CHANNEL_ERROR', 4, 2],
  ['a2', 'Queue backlog', null, true, 'QUEUE_DEPTH', 2, 1],
  ['a3', 'No traffic for 30 minutes', 'ADT should never go quiet', false, 'NO_MESSAGES', 1, 1],
].map(([id, name, description, enabled, triggerType, channelCount, actionCount]) => ({
  id, name, description, enabled, triggerType, revision: 1, channelCount, actionCount, createdAt: ago(50000), updatedAt: ago(3000), failures: id === 'a1' ? alertFailures : [],
}));

const events = Array.from({ length: 12 }, (_, i) => ({
  id: 900 - i, level: ['INFORMATION', 'WARNING', 'ERROR'][i % 3], name: ['CHANNEL_CREATED', 'CHANNEL_DEPLOYED', 'MESSAGE_ERROR', 'SETTINGS_CHANGED', 'TAG_UPDATED'][i % 5],
  outcome: i % 3 === 2 ? 'FAILURE' : 'SUCCESS', userId: i % 2 ? 'u1' : null, channelId: i % 4 === 1 ? 'c1' : null,
  ipAddress: '10.0.4.12', createdAt: ago(i * 11),
}));

const auditRows = [
  ['USER_LOGIN', 'SUCCESS', 'u1', { username: 'kpatel' }],
  ['ACCESS_DENIED', 'FAILURE', 'u2', { method: 'GET', route: '/api/v1/channels/:id/messages', reason: 'no_permission', status: 403, principal: 'user', repeatsSinceLast: 0 }],
  ['USER_LOGIN_FAILED', 'FAILURE', null, { username: 'admin', reason: 'invalid_password' }],
  ['EVENTS_PURGED', 'SUCCESS', 'u1', { olderThanDays: 90 }],
  ['USER_LOGOUT', 'SUCCESS', 'u2', {}],
].map(([action, outcome, userId, attributes], i) => ({
  id: 500 - i, occurredAt: ago(i * 7), action, outcome, userId, channelId: null, ipAddress: '10.0.4.12', attributes,
}));

export const settings = [
  ['s1', 'general.server_name', 'GalvaniGraph (staging)', 'string', 'Display name for this server instance', 'general'],
  ['s2', 'general.default_admin_address', 'integration-team@hospital.example', 'string', null, 'general'],
  ['s3', 'smtp.host', 'smtp.hospital.example', 'string', 'SMTP server hostname', 'smtp'],
  ['s4', 'smtp.port', '587', 'number', 'SMTP server port', 'smtp'],
  ['s5', 'smtp.secure', 'false', 'boolean', null, 'smtp'],
  ['s13', 'smtp.require_tls', 'true', 'boolean', null, 'smtp'],
  ['s14', 'smtp.ca_cert_id', 'ca1', 'string', null, 'smtp'],
  ['s6', 'smtp.from', 'galvanigraph@hospital.example', 'string', null, 'smtp'],
  ['s7', 'smtp.auth_user', 'galvanigraph', 'string', null, 'smtp'],
  ['s8', 'smtp.auth_pass', '__REDACTED__', 'password', null, 'smtp'],
  ['s9', 'pruner.enabled', 'true', 'boolean', 'Run the data pruner nightly', 'pruner'],
  ['s10', 'pruner.cron_expression', '0 3 * * *', 'string', null, 'pruner'],
  ['s11', 'features.maintenance_mode', 'false', 'boolean', null, 'features'],
  ['s12', 'audit.retention_years', '6', 'number', null, 'audit'],
  ['s14', 'logging.script_output', 'false', 'boolean', null, 'logging'],
  ['s15', 'alerts.queue_check_seconds', '30', 'number', null, 'alerts'],
].map(([id, key, value, type, description, category]) => ({ id, key, value, revision: 1, type, description, category, createdAt: ago(90000), updatedAt: ago(500) }));

const deletedChannels = [
  ['7f3c1a52-0c1d-4c3e-9a55-2f6f2a9f1a01', 'ADT Inbound - Cerner (retired)', 182_344, 12, 20_000, 900, 30],
  ['b2d90e11-77aa-4c21-8f0d-91d7c3b6ef02', 'Billing 837 Outbound', 48, 0, 90_000, 60_000, null],
].map(([channelId, name, messages, undelivered, first, last, prunedAfterDays]) => ({
  channelId, name, messages, undelivered, prunedAfterDays, deletedAt: ago(800), firstReceivedAt: ago(first), lastReceivedAt: ago(last),
}));

const systemInfo = {
  server: { version: '0.1.0', nodeVersion: 'v24.11.0', env: 'production', pid: 4127, uptime: 389_200, startedAt: ago(6487), hostname: 'mirth-prod-01', timeZone: 'America/Chicago' },
  os: { platform: 'linux', release: '6.8.0-49-generic', arch: 'x64', cpus: 8, loadAverage: [0.42, 0.38, 0.31], totalMemory: 16 * 2 ** 30, freeMemory: 9.4 * 2 ** 30 },
  memory: { rss: 512 * 2 ** 20, heapUsed: 214 * 2 ** 20, heapTotal: 300 * 2 ** 20, heapLimit: 4144 * 2 ** 20, external: 12 * 2 ** 20 },
  engine: { deployed: 6, started: 4, stopped: 1, paused: 1 },
  database: { connected: true, latencyMs: 2.4, version: '17.2', sizeBytes: 38.6 * 2 ** 30 },
  audit: { rowsOutsideMonths: 0, lostRecords: 0 },
};

const logs = [
  [30, 'INFO', 'engine', 'Channel "ADT Inbound - Epic" started'],
  [40, 'WARN', 'connector.tcp', 'Connection to ehr.example.test:7001 reset; retrying (1/3)'],
  [50, 'ERROR', 'pipeline', 'Destination "To EHR" failed after 3 attempts: ECONNREFUSED'],
  [20, 'DEBUG', 'pruner', 'Next pruner run scheduled for 02:00'],
  [30, 'INFO', 'http', 'GET /api/v1/channels/statistics 200 4ms'],
].map(([level, levelLabel, logger, message], i) => ({ timestamp: ago(i * 2), level, levelLabel, logger, message, seq: 100 - i }));

const libraries = [
  { id: 'l1', name: 'HL7 helpers', description: 'Segment and field utilities', revision: 4, templateCount: 2, channelIds: ['c1', 'c2'], outsideScopeCount: 3, createdAt: ago(90000), updatedAt: ago(800) },
  { id: 'l2', name: 'Date formatting', description: null, revision: 1, templateCount: 1, createdAt: ago(90000), updatedAt: ago(5000) },
];
const templates = [
  ['t1', 'l1', 'getPatientName', 'Formats PID-5 as "Last, First"'],
  ['t2', 'l1', 'normalizeMrn', null],
  ['t3', 'l2', 'toIsoDate', 'HL7 TS to ISO 8601'],
].map(([id, libraryId, name, description]) => ({
  id, libraryId, name, description, type: 'FUNCTION', language: name === 'getPatientName' ? 'TYPESCRIPT' : 'JAVASCRIPT',
  code: name === 'getPatientName'
    ? "/**\n * Formats PID-5 as \"Last, First\".\n * @param raw - the raw HL7 message\n */\nfunction getPatientName(raw: string): string {\n  const hl7 = parseHL7(raw);\n  return `${hl7.get('PID.5.1') ?? ''}, ${hl7.get('PID.5.2') ?? ''}`;\n}"
    : `function ${name}(value) {\n  return value;\n}`,
  contexts: ['SOURCE_FILTER_TRANSFORMER'], revision: 1, createdAt: ago(9000), updatedAt: ago(900),
}));

const alertDetail = {
  ...{ id: 'a1', name: 'Channel errors', description: 'Any errored message on a production channel', enabled: true, triggerType: 'CHANNEL_ERROR', revision: 1, channelCount: 2, actionCount: 1, createdAt: ago(50000), updatedAt: ago(3000) },
  // 'gone' is a deleted channel, which the alert keeps.
  trigger: { type: 'CHANNEL_ERROR', errorTypes: ['ANY'], regex: null }, channelIds: ['c1', 'c2', 'gone'],
  actions: [{ id: 'aa1', actionType: 'EMAIL', recipients: ['oncall@example.test'], properties: null }, { id: 'aa2', actionType: 'CHANNEL', recipients: [], properties: { channelId: 'gone' } }],
  subjectTemplate: 'GalvaniGraph: ${channelName} errored', bodyTemplate: '${error}', reAlertIntervalMs: 900000, maxAlerts: 5, failures: alertFailures,
};

const alertOn = (id, name, trigger) => ({ ...alertDetail, failures: [], id, name, description: null, triggerType: trigger.type, trigger, channelIds: ['c1'] });
const alertsOnOtherThings = [
  alertOn('a2', 'Queue backlog', { type: 'QUEUE_DEPTH', depth: { moreThan: 100, forMinutes: 5 }, oldestMinutes: 30, destination: null }),
  alertOn('a3', 'No traffic for 30 minutes', { type: 'NO_MESSAGES', windowMinutes: 30, activeHours: { days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '07:00', end: '19:00', timeZone: 'America/Chicago' } }),
  alertOn('a4', 'Failures of the lab feed', { type: 'ERROR_RATE', windowMinutes: 15, moreThan: 10, percent: { moreThan: 5, ofAtLeast: 20 } }),
  { ...alertOn('a6', 'Certificates', { type: 'CERTIFICATE_EXPIRY' }), channelIds: [], reAlertIntervalMs: null, maxAlerts: null },
];
const webhook = { method: 'POST', host: 'events.pagerduty.com', headerNames: ['X-Site'], hasKey: true, hasSigningSecret: false, includeErrorText: true, whenCleared: true, body: '{\n  "routing_key": "${key}",\n  "event_action": "${event}",\n  "dedup_key": "${dedupKey}",\n  "payload": {\n    "summary": "${alertName} on ${channelName}: ${errorMessage}",\n    "source": "${channelName}",\n    "severity": "error"\n  }\n}' };
alertsOnOtherThings.push({
  ...alertOn('a5', 'Page the on-call', alertsOnOtherThings[0].trigger),
  actions: [{ id: 'aa5', actionType: 'WEBHOOK', recipients: [], properties: webhook }],
  failures: [{ actionId: 'aa5', at: ago(25), attempts: 4, error: 'HTTP 503 from events.pagerduty.com' }],
});

const collection = { id: 'k1', name: 'pending-orders', description: 'Orders waiting for a result, by accession', indexedFields: ['accession', 'facility'], defaultTtlSeconds: 2592000, revision: 1, createdAt: ago(90000), updatedAt: ago(100) };

const FACILITIES = ['North Campus', 'South Clinic', 'Main Hospital'];
const collectionRecords = Array.from({ length: 12 }, (_, i) => ({
  id: `rec${String(i)}`,
  fields: { accession: `ACC${String(20481 - i)}`, facility: FACILITIES[i % 3] },
  payload: i % 4 === 3
    ? `{"orderId":"ORD-${String(7700 + i)}","test":"CBC","status":"pending"}`
    : `MSH|^~\\&|EPIC|${FACILITIES[i % 3].toUpperCase().replace(' ', '_')}|LAB|LAB|20261026${String(1000 + i)}||ORM^O01|MSG${String(90000 + i)}|P|2.5.1\rPID|1||MRN${String(400 + i)}`,
  // Two are past their expiry. The page asks the real clock, so the others expire years from now.
  revision: 1,
  expireAt: new Date(NOW + (i === 2 || i === 9 ? 0 : 3650 * 86400000) - i * 3600000).toISOString(),
  createdAt: ago(i * 7 + 2),
}));

const TEST_INPUT = 'MSH|^~\\&|EPIC|MAIN|HUB|MAIN|20261026091400||ADT^A08|TEST0001|T|2.5\rEVN|A08|20261026091400\rPID|1||4821^^^MAIN^MR||TESTPATIENT^ADA||19700101|F|||1 TEST STREET^^TESTVILLE\rPV1|1|I|ICU^2^1\r';
const TEST_SENT = 'MSH|^~\\&|GALVANI|HUB|EHR|MAIN|||ADT^A08|TEST0001|P|2.5\rEVN|A08\rPID|1||0000004821||TESTPATIENT\r';

const testCases = [
  { id: 't1', name: 'Update of an inpatient', description: 'The MRN goes out with 10 digits.', revision: 2, updatedAt: ago(1500) },
  { id: 't2', name: 'Outpatients are left out', description: '', revision: 1, updatedAt: ago(1510) },
  { id: 't3', name: 'The EHR refuses the message', description: 'It waits in the queue and is sent again.', revision: 1, updatedAt: ago(1520) },
  { id: 't4', name: 'A facility the lookup does not know', description: '', revision: 1, updatedAt: ago(1530) },
];
const testCaseDetail = {
  ...testCases[0],
  case: {
    input: TEST_INPUT, sourceMap: {}, time: '2026-10-26T09:14:00.000Z', maps: { global: {}, globalChannel: {}, configuration: { 'epic.facility': 'MAIN' } },
    answers: [{ metaDataId: 1, status: 'SENT', content: 'MSH|^~\\&|EHR|MAIN|HUB|MAIN|20261026091401||ACK^A08|1|P|2.5\rMSA|AA|TEST0001\r', final: false }], calls: [],
  },
  expected: { outcome: 'PROCESSED', destinations: [{ metaDataId: 1, status: 'SENT', content: TEST_SENT, variables: { mrn: '0000004821' } }], metadata: { MRN: '0000004821' } },
};

const testResult = {
  outcome: 'PROCESSED', error: null, reply: { status: 'PROCESSED', response: 'MSH|^~\\&|HUB|MAIN|EPIC|MAIN|20261026091400||ACK^A08|1|T|2.5\rMSA|AA|TEST0001\r', queued: false },
  destinations: [{ metaDataId: 1, name: 'To EHR', status: 'SENT', content: TEST_SENT.replace('0000004821', '4821'), variables: { mrn: '4821' }, response: 'MSA|AA|TEST0001', error: null }],
  metadata: { MRN: '4821' }, calls: [{ at: 0, kind: 'collectionFind', target: 'facilities', passed: {} }],
  logs: [{ at: 'DEPLOY', script: 'Deploy script', level: 'INFO', text: 'ADT channel deployed' }],
  missing: { calls: [], answers: [], configuration: [] }, timeZone: 'America/Chicago', durationMs: 214,
};
/** What the server answers a try of one test case with. */
export const TRIED_TEST_CASE = { verdict: 'FAILED', differences: [], result: testResult };
export const TRIED_WITHOUT_ALL = {
  verdict: null, differences: [],
  result: { ...testResult, missing: { calls: [{ at: 0, kind: 'collectionFind', target: 'facilities' }, { at: 1, kind: 'httpFetch', target: 'GET https://codes.example.test/v2/facilities' }], answers: [1], configuration: ['epic.facility'] } },
};
const ran = (i, verdict, more = {}) => ({ id: testCases[i].id, name: testCases[i].name, revision: testCases[i].revision, verdict, error: null, differences: [], missing: 0, durationMs: 200, ...more });
export const TEST_CASES_RUN = {
  passed: false,
  cases: [
    ran(0, 'FAILED', { differences: [{ metaDataId: 1, what: 'content' }, { metaDataId: 1, what: 'variables.mrn' }, { metaDataId: null, what: 'metadata.MRN' }] }), ran(1, 'PASSED'),
    ran(2, 'NOT_RUN', { error: 'The time for all the cases was used up' }), ran(3, 'INCOMPLETE', { missing: 2 }),
  ],
};

const replayed = (messageId, verdict, more = {}) => ({ messageId, receivedAt: ago(2 + (48213 - messageId) * 7), verdict, reasons: [], differences: [], asStored: true, durationMs: 240, ...more });
const REPLAYED_DIFFERENCES = [
  { metaDataId: 1, what: 'content', expected: TEST_SENT, actual: TEST_SENT.replace('0000004821', '4821') },
  { metaDataId: 1, what: 'variables.mrn', expected: '0000004821', actual: '4821' },
];
const DIFFERENT = replayed(48211, 'DIFFERS', { differences: REPLAYED_DIFFERENCES.map(({ metaDataId, what }) => ({ metaDataId, what })) });
const REPLAYED_VERSIONS = { deployedRevision: 6, savedRevision: 7, settingsChanged: [1] };
export const REPLAY = {
  ...REPLAYED_VERSIONS,
  messages: [
    replayed(48213, 'SAME'), replayed(48212, 'NOT_COMPARABLE', { reasons: ['CALL'], asStored: null }), DIFFERENT,
    ...Array.from({ length: 17 }, (_, i) => replayed(48210 - i, 'SAME')),
  ],
};
export const REPLAYED_MESSAGE = { ...REPLAYED_VERSIONS, message: DIFFERENT, differences: REPLAYED_DIFFERENCES, deployed: testResult, saved: testResult };

const page = (data) => ({ data, pagination: { page: 1, pageSize: 25, total: data.length, totalPages: 1 } });

/** The `data` to answer a GET with; `undefined` answers an empty list. */
export function route(pathname, search) {
  const p = pathname.replace(/^\/api\/v1/, '');
  if (p === '/channels') return { data: CHANNELS.map(([id, name, sourceConnectorType]) => ({ id, name, sourceConnectorType })), pagination: { page: 1, pageSize: 100, total: CHANNELS.length, totalPages: 1 } };
  if (p === '/channels/statistics') return stats;
  if (p === '/channels/status') return status;
  if (p === '/channels/c1') return channelDetail;
  if (p === '/channels/c1/revisions') return revisions;
  if (p === '/channels/c1/test-cases') return testCases;
  if (p === '/channels/c1/test-cases/t1') return testCaseDetail;
  const rev = /^\/channels\/c1\/revisions\/(\d)$/.exec(p);
  if (rev) return revisionDetail(Number(rev[1]));

  if (p === '/channels/c8') return queueChannelDetail;
  if (p === '/channels/c6') return billingDetail;
  if (p === '/channels/c12') return mirthDetail;
  if (p === '/channels/c9') return scriptedDetail;
  if (p === '/channels/c10') return databaseSourceDetail;
  if (p === '/channels/c11') return mailDetail;
  if (p === '/channels/c5') return dicomDetail;
  if (p === '/channels/c4') return httpDetail;
  if (p === '/channels/c7') return sftpDetail;
  if (p === '/channels/c1/messages' || p === '/channels/c5/messages') return { items: messages, total: 48211, limit: 25, offset: 0 };
  const opened = messages.find((m) => p === `/channels/c1/messages/${String(m.messageId)}` || p === `/channels/c5/messages/${String(m.messageId)}`);
  if (opened) return { ...opened, serverId: 'server-01', lineage: { original: opened.messageId === 48211 ? { messageId: 48102, stored: true } : null, later: [], moreLater: false }, connectors: opened.connectors.map((c) => ({ ...c, content: c.metaDataId === 0 ? (opened.messageId === 48211 ? { raw: HL7_RAW, transformed: HL7_TRANSFORMED, scriptLog: SCRIPT_LOG } : { scriptLog: SCRIPT_LOG }) : STORED_ANSWER })) };
  if (/^\/channels\/[^/]+\/reprocess-jobs\/latest$/.test(p)) return null;
  if (p === '/channels/c1/reprocess-jobs/j1/items') {
    const FAILURES = { 48210: 'The raw content of this message was pruned, so it cannot be reprocessed', 48209: 'The image of this message is gone. Put it back under /var/lib/galvanigraph/dicom/1.2.840.113619.2.55.3.604688119.868.1234567890.1.dcm to reprocess it' };
    const items = messages.map(({ messageId }, i) => ({ messageId, metaDataId: null, state: FAILURES[messageId] ? 'FAILED' : i < 8 ? 'DONE' : 'WAITING', newMessageId: FAILURES[messageId] || i >= 8 ? null : 48300 + i, reason: FAILURES[messageId] ?? null }));
    return { items, total: 3120 };
  }
  if (p === '/messages') {
    const items = search.includes('status=ERROR') ? traffic.filter((t) => t.status === 'ERROR') : traffic;
    return { items, total: items.length, limit: 25, offset: 0 };
  }
  if (p === '/tags') return tags;
  if (p === '/tags/assignments') return [{ tagId: 't1', channelId: 'c1' }, { tagId: 't1', channelId: 'c2' }, { tagId: 't2', channelId: 'c3' }, { tagId: 't3', channelId: 'c2' }];
  if (p === '/channel-groups') return groups;
  if (p === '/channel-groups/memberships') return [{ channelGroupId: 'g1', channelId: 'c1' }, { channelGroupId: 'g1', channelId: 'c2' }, { channelGroupId: 'g1', channelId: 'c3' }, { channelGroupId: 'g2', channelId: 'c5' }];
  if (p === '/users') return users;
  if (p === '/auth/methods') return { singleSignOn: { label: singleSignOn.label } };
  if (p === '/auth/reauthenticate') return { password: true, singleSignOn: null };
  if (p === '/auth/oidc/identity') return { issuer: ISSUER, subject: identities[0].subject };
  if (p === '/single-sign-on') return singleSignOn;
  if (/^\/users\/[^/]+\/identities$/.test(p)) return { issuer: ISSUER, links: identities };
  if (/^\/users\/[^/]+\/assignments$/.test(p)) return assignments;
  if (/^\/channels\/[^/]+\/access$/.test(p)) return channelAccess;
  if (p === '/roles') return roles;
  if (p === '/api-keys') return apiKeys;
  if (p === '/alerts') return page(alerts);
  if (p === '/events') return page(events);
  if (p === '/audit') return page(auditRows);
  if (p === '/settings') return settings;
  if (p === '/system') return systemInfo;
  if (p === '/admin/prune/deleted-channels') return deletedChannels;
  if (p === '/system/logs') return { entries: logs, total: logs.length };
  if (p === '/admin/prune/schedule') return { enabled: true, cronExpression: '0 2 * * *', revisions: { enabled: 1, cronExpression: 1 }, lastRunAt: ago(720), lastRunResult: { channelsPruned: 4, totalDeleted: 18230, failed: false, failedChannelIds: [], completedAt: ago(715) } };
  if (p === '/code-templates/libraries') return libraries;
  if (p === '/code-templates') return templates;
  if (p === '/global-scripts') {
    return {
      deploy: '// Runs when any channel deploys\n', undeploy: '', preprocessor: 'return rawData;\n', postprocessor: '',
      languages: { deploy: 'TYPESCRIPT', undeploy: 'JAVASCRIPT', preprocessor: 'JAVASCRIPT', postprocessor: 'JAVASCRIPT' },
      revisions: { deploy: 2, undeploy: 1, preprocessor: 1, postprocessor: 1 },
    };
  }
  if (p === '/resources') return [
    { id: 'r1', name: 'facility-codes.json', description: 'Facility code lookup', mimeType: 'application/json', sizeBytes: 18234, createdAt: ago(90000), updatedAt: ago(4000) },
    { id: 'r2', name: 'zip-to-county.csv', description: null, mimeType: 'text/csv', sizeBytes: 1048576, createdAt: ago(90000), updatedAt: ago(40000) },
  ];
  if (p === '/resources/r1') return { id: 'r1', name: 'facility-codes.json', description: 'Facility code lookup', mimeType: 'application/json', content: '{\n  "N": "North",\n  "S": "South"\n}\n', sizeBytes: 18234, createdAt: ago(90000), updatedAt: ago(4000) };
  if (p === '/collections') return [collection];
  if (p === '/collections/k1') return collection;
  if (p === '/collections/k1/records') return { items: collectionRecords, total: 214 };
  if (p === '/datasources') return [
    { id: 'ds3', name: 'billing', description: 'Billing codes', driver: 'mysql', host: 'billing-db.example.test', port: 3306, database: 'billing', user: 'galvanigraph_ro', readOnly: true, tls: false, serverPublicKey: '', maxConnections: 5, statementTimeoutMs: 30000, maxRows: 10000, createdAt: ago(80000), updatedAt: ago(8000) },
    { id: 'ds1', name: 'ehr-replica', description: 'Read-only EHR reporting replica', driver: 'postgres', host: 'ehr-replica.example.test', port: 5432, database: 'ehr', user: 'galvanigraph_ro', readOnly: true, tls: true, serverPublicKey: '', maxConnections: 5, statementTimeoutMs: 10000, maxRows: 1000, createdAt: ago(90000), updatedAt: ago(9000) },
    { id: 'ds2', name: 'lis-orders', description: 'Orders of the laboratory system', driver: 'sqlserver', host: 'lis-db.example.test\\LAB', port: 1433, database: 'lis', user: 'galvanigraph', readOnly: false, tls: true, serverPublicKey: '', maxConnections: 5, statementTimeoutMs: 30000, maxRows: 10000, createdAt: ago(80000), updatedAt: ago(8000) },
  ];
  if (p === '/global-map') return [
    { key: 'lastAdtSequence', value: '48211', updatedAt: ago(1) },
    { key: 'ehr.maintenanceWindow', value: 'false', updatedAt: ago(600) },
  ];
  if (p === '/config-map') return [
    { category: 'endpoints', name: 'ehr.host', value: 'ehr.example.test' },
    { category: 'endpoints', name: 'ehr.port', value: '7001' },
    { category: 'flags', name: 'sendAcks', value: 'true' },
  ];
  const certificate = { id: 'cert1', name: 'ehr-mllp-tls', description: 'TLS for the EHR MLLP link', type: 'SERVER', fingerprint: 'AB:CD:EF:01:23:45:67:89', issuer: 'CN=Example Test CA', subject: 'CN=ehr.example.test', notBefore: ago(400000), notAfter: new Date(NOW + 20 * 86400000).toISOString(), hasPrivateKey: true, createdAt: ago(400000), updatedAt: ago(400000) };
  const ca = { ...certificate, id: 'ca1', name: 'Hospital CA', description: 'Signs the servers of the hospital', type: 'CA', subject: 'CN=Example Test CA', notAfter: new Date(NOW + 900 * 86400000).toISOString(), hasPrivateKey: false };
  if (p === '/certificates') return [certificate, ca];
  if (p === '/certificates/cert1') return { ...certificate, certificatePem: '-----BEGIN CERTIFICATE-----\nMIIDexample\n-----END CERTIFICATE-----' };
  if (p === '/extensions') return [
    { id: 'x1', name: 'HL7 v2 data type', version: '0.1.0', type: 'DATA_TYPE', description: 'Parse and serialize HL7 v2', capabilities: ['parse', 'serialize'] },
    { id: 'x2', name: 'DICOM connector', version: '0.1.0', type: 'CONNECTOR', description: 'C-STORE SCP and SCU', capabilities: ['source', 'destination'] },
  ];
  if (p === '/alerts/a1') return alertDetail;
  const otherAlert = alertsOnOtherThings.find((a) => p === `/alerts/${a.id}`);
  if (otherAlert) return otherAlert;
  return undefined;
}
