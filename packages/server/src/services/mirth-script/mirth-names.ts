// The names Mirth gives its scripts beside JavaScript's own, and what there is instead.

const JAVA = 'a Java class: use JavaScript, or Dates, Base64, Hex, Hash and newUUID';
const RESPONSE = 'Mirth\'s response object: in GalvaniGraph a script does not decide whether a message counts as delivered (an HTTP destination\'s acceptedStatusCodes names refusals that do), and $r(name) has the status and content of an answer';
const E4X = 'XML in the script: read and write HL7 with msg.find, msg.set and msg.segments, or build text';
const ATTACHMENT = 'attachments stay in the message in GalvaniGraph: read them there';
const NEW_SEGMENT = 'a new segment: use msg.insertSegment(name, { after: segment }), and mind that Mirth\'s createSegment overwrites a segment that is there';
const CHANNEL_NAME = 'the channel\'s name and id are not given to this script: write them in it';

const NOT_HERE: Readonly<Record<string, string>> = {
  Packages: JAVA, java: JAVA, javax: JAVA, org: JAVA, com: JAVA, importPackage: JAVA, importClass: JAVA, JavaImporter: JAVA, JavaAdapter: JAVA, SimpleDateFormat: JAVA,
  XML: E4X, XMLList: E4X, Namespace: E4X, QName: E4X, xml: E4X, xmllist: E4X, namespace: E4X, qname: E4X, getArrayOrXmlLength: E4X,
  createSegment: NEW_SEGMENT, createSegmentAfter: NEW_SEGMENT,
  ResponseFactory: RESPONSE, Response: RESPONSE, Status: RESPONSE, SENT: RESPONSE, QUEUED: RESPONSE, ERROR: RESPONSE, FILTERED: RESPONSE,
  responseStatus: RESPONSE, responseStatusMessage: RESPONSE, responseErrorMessage: RESPONSE, response: RESPONSE,
  Attachment: ATTACHMENT, AttachmentUtil: ATTACHMENT, getAttachment: ATTACHMENT, getAttachments: ATTACHMENT, getAttachmentIds: ATTACHMENT, addAttachment: ATTACHMENT, updateAttachment: ATTACHMENT,
  router: 'sending to another channel: use await routeMessage(channelName, text), which throws when the channel is not started',
  VMRouter: 'sending to another channel: use await routeMessage(channelName, text), which throws when the channel is not started',
  RawMessage: 'sending to another channel: use await routeMessage(channelName, text)',
  DatabaseConnectionFactory: 'a database connection: use await dbQuery(dataSource, sql, params) with a Data Source',
  FileUtil: 'files: use a File destination; for base64 use Base64.encode and Base64.decode',
  HashUtil: 'a hash: use Hash.sha256 or Hash.hmacSha256; MD5 and SHA-1 are not available',
  HTTPUtil: 'HTTP: use await httpFetch(url, options)',
  SMTPConnectionFactory: 'e-mail: use an SMTP destination', SMTPConnection: 'e-mail: use an SMTP destination',
  alerts: 'an alert: use an alert on the channel\'s errors, and throw an Error', AlertSender: 'an alert: use an alert on the channel\'s errors, and throw an Error',
  ACKGenerator: 'an acknowledgement: use createACK(rawData, code, text)',
  ChannelUtil: 'starting and stopping channels from a script is not possible', ContextFactory: JAVA,
  SerializerFactory: 'reading another data type: use parseHL7(text) for HL7, or JSON.parse',
  DICOMUtil: 'DICOM images in a script are not available', NCPDPUtil: 'NCPDP is not available', EncryptionUtil: 'encryption is not available in a script',
  XmlUtil: 'use text or JSON', JsonUtil: 'use JSON.parse and JSON.stringify', ListBuilder: JAVA, MapBuilder: JAVA, Lists: JAVA, Maps: JAVA,
  resultMap: 'the row of a database query: read msg.column', dbConn: 'a database connection: use await dbQuery(dataSource, sql, params) with a Data Source',
  template: 'Mirth\'s template text', phase: 'Mirth\'s phase', contextFactory: JAVA, connector: 'Mirth\'s connector', alert: 'an alert: use an alert on the channel\'s errors',
  channelId: CHANNEL_NAME, channelName: CHANNEL_NAME, eval: 'eval, which GalvaniGraph does not run',
};

export function whyNotHere(name: string): string | null {
  return Object.hasOwn(NOT_HERE, name) ? NOT_HERE[name]! : null;
}

/** JavaScript's own, and the few of Mirth's that are the same here. */
const SAME: ReadonlySet<string> = new Set([
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Math', 'JSON', 'RegExp', 'Date', 'Error', 'TypeError', 'RangeError', 'SyntaxError', 'Function', 'Symbol', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Promise',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape', 'Infinity', 'NaN', 'undefined', 'arguments',
  'logger', 'destinationSet',
]);

export function isSameHere(name: string): boolean {
  return SAME.has(name);
}
