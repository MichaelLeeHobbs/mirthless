// Element names, property classes and nesting match a real Mirth Connect 4.5 server backup. The
// builder must not bend toward what the importer happens to read: when in doubt, copy a real export.
//
// Scripts inside are written the way a Mirth (Rhino) channel writes them.

const V = '4.5.0';

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

const RESOURCE_IDS = '<resourceIds class="linked-hash-map"><entry><string>Default Resource</string><string>[Default Resource]</string></entry></resourceIds>';

export type DataType = 'HL7V2' | 'JSON' | 'XML' | 'RAW' | 'DELIMITED' | 'EDI/X12' | 'DICOM';

export interface DelimitedOptions {
  readonly columnDelimiter?: string;
  readonly recordDelimiter?: string;
  readonly columnNames?: string;
}

function hl7Props(tag: string, splitType = 'MSH_Segment'): string {
  return `<${tag} class="com.mirth.connect.plugins.datatypes.hl7v2.HL7v2DataTypeProperties" version="${V}">
  <serializationProperties class="com.mirth.connect.plugins.datatypes.hl7v2.HL7v2SerializationProperties" version="${V}"><handleRepetitions>true</handleRepetitions><handleSubcomponents>true</handleSubcomponents><useStrictParser>false</useStrictParser><useStrictValidation>false</useStrictValidation><stripNamespaces>true</stripNamespaces><segmentDelimiter>\\r</segmentDelimiter><convertLineBreaks>true</convertLineBreaks></serializationProperties>
  <deserializationProperties class="com.mirth.connect.plugins.datatypes.hl7v2.HL7v2DeserializationProperties" version="${V}"><useStrictParser>false</useStrictParser><useStrictValidation>false</useStrictValidation><segmentDelimiter>\\r</segmentDelimiter></deserializationProperties>
  <batchProperties class="com.mirth.connect.plugins.datatypes.hl7v2.HL7v2BatchProperties" version="${V}"><splitType>${splitType}</splitType><batchScript></batchScript></batchProperties>
  <responseGenerationProperties class="com.mirth.connect.plugins.datatypes.hl7v2.HL7v2ResponseGenerationProperties" version="${V}"><segmentDelimiter>\\r</segmentDelimiter><successfulACKCode>AA</successfulACKCode><successfulACKMessage></successfulACKMessage><errorACKCode>AE</errorACKCode><errorACKMessage>An Error Occurred Processing Message.</errorACKMessage><rejectedACKCode>AR</rejectedACKCode><rejectedACKMessage>Message Rejected.</rejectedACKMessage><msh15ACKAccept>false</msh15ACKAccept><dateFormat>yyyyMMddHHmmss.SSS</dateFormat></responseGenerationProperties>
  <responseValidationProperties class="com.mirth.connect.plugins.datatypes.hl7v2.HL7v2ResponseValidationProperties" version="${V}"><successfulACKCode>AA,CA</successfulACKCode><errorACKCode>AE,CE</errorACKCode><rejectedACKCode>AR,CR</rejectedACKCode><validateMessageControlId>true</validateMessageControlId><originalMessageControlId>Destination_Encoded</originalMessageControlId><originalIdMapVariable></originalIdMapVariable></responseValidationProperties>
</${tag}>`;
}

function dataTypeProps(tag: string, type: DataType, delimited?: DelimitedOptions): string {
  switch (type) {
    case 'HL7V2': return hl7Props(tag);
    case 'JSON': return `<${tag} class="com.mirth.connect.plugins.datatypes.json.JSONDataTypeProperties" version="${V}"><batchProperties class="com.mirth.connect.plugins.datatypes.json.JSONBatchProperties" version="${V}"><splitType>JavaScript</splitType><batchScript></batchScript></batchProperties></${tag}>`;
    case 'XML': return `<${tag} class="com.mirth.connect.plugins.datatypes.xml.XMLDataTypeProperties" version="${V}"><serializationProperties class="com.mirth.connect.plugins.datatypes.xml.XMLSerializationProperties" version="${V}"><stripNamespaces>false</stripNamespaces></serializationProperties><batchProperties class="com.mirth.connect.plugins.datatypes.xml.XMLBatchProperties" version="${V}"><splitType>Element_Name</splitType><elementName></elementName><level>1</level><query></query><batchScript></batchScript></batchProperties></${tag}>`;
    case 'RAW': return `<${tag} class="com.mirth.connect.plugins.datatypes.raw.RawDataTypeProperties" version="${V}"><batchProperties class="com.mirth.connect.plugins.datatypes.raw.RawBatchProperties" version="${V}"><splitType>JavaScript</splitType><batchScript></batchScript></batchProperties></${tag}>`;
    case 'DELIMITED': return `<${tag} class="com.mirth.connect.plugins.datatypes.delimited.DelimitedDataTypeProperties" version="${V}">
  <serializationProperties class="com.mirth.connect.plugins.datatypes.delimited.DelimitedSerializationProperties" version="${V}"><columnDelimiter>${esc(delimited?.columnDelimiter ?? ',')}</columnDelimiter><recordDelimiter>${esc(delimited?.recordDelimiter ?? '\\n')}</recordDelimiter><columnWidths/><quoteToken>&quot;</quoteToken><escapeWithDoubleQuote>true</escapeWithDoubleQuote><quoteEscapeToken>\\</quoteEscapeToken><columnNames>${esc(delimited?.columnNames ?? '')}</columnNames><numberedRows>false</numberedRows><ignoreCR>true</ignoreCR></serializationProperties>
  <deserializationProperties class="com.mirth.connect.plugins.datatypes.delimited.DelimitedDeserializationProperties" version="${V}"><columnDelimiter>${esc(delimited?.columnDelimiter ?? ',')}</columnDelimiter><recordDelimiter>${esc(delimited?.recordDelimiter ?? '\\n')}</recordDelimiter><columnWidths/><quoteToken>&quot;</quoteToken><escapeWithDoubleQuote>true</escapeWithDoubleQuote><quoteEscapeToken>\\</quoteEscapeToken></deserializationProperties>
  <batchProperties class="com.mirth.connect.plugins.datatypes.delimited.DelimitedBatchProperties" version="${V}"><splitType>Record</splitType><batchSkipRecords>0</batchSkipRecords><batchMessageDelimiter></batchMessageDelimiter><batchMessageDelimiterIncluded>false</batchMessageDelimiterIncluded><batchGroupingColumn></batchGroupingColumn><batchScript></batchScript></batchProperties>
</${tag}>`;
    case 'DICOM': return `<${tag} class="com.mirth.connect.plugins.datatypes.dicom.DICOMDataTypeProperties" version="${V}"/>`;
    case 'EDI/X12': return `<${tag} class="com.mirth.connect.plugins.datatypes.edi.EDIDataTypeProperties" version="${V}"><serializationProperties class="com.mirth.connect.plugins.datatypes.edi.EDISerializationProperties" version="${V}"><segmentDelimiter>~</segmentDelimiter><elementDelimiter>*</elementDelimiter><subelementDelimiter>:</subelementDelimiter><inferX12Delimiters>true</inferX12Delimiters></serializationProperties><batchProperties class="com.mirth.connect.plugins.datatypes.edi.EDIBatchProperties" version="${V}"><splitType>JavaScript</splitType><batchScript></batchScript></batchProperties></${tag}>`;
    default: return '';
  }
}

export interface ScriptStep { readonly name: string; readonly script: string }
export interface MapperStep {
  readonly name: string;
  readonly variable: string;
  readonly mapping: string;
  readonly defaultValue?: string;
  readonly replacements?: ReadonlyArray<readonly [string, string]>;
  readonly scope?: 'CONNECTOR' | 'CHANNEL' | 'GLOBAL_CHANNEL' | 'GLOBAL' | 'RESPONSE';
}
export interface MessageBuilderStep extends Omit<MapperStep, 'variable' | 'scope'> { readonly segment: string }
type PlainStep = ScriptStep | MapperStep | MessageBuilderStep;
interface Iterates { readonly name: string; readonly target: string; readonly indexVariable: string }
export interface IteratorStep extends Iterates { readonly children: readonly PlainStep[] }
export type Step = PlainStep | IteratorStep;
interface Operates { readonly operator?: 'NONE' | 'AND' | 'OR' }
export interface ScriptRule extends Operates { readonly name: string; readonly script: string }
export interface RuleBuilderRule extends Operates { readonly name: string; readonly field: string; readonly condition: string; readonly values: readonly string[] }
export interface IteratorRule extends Operates, Iterates { readonly intersectIterations: boolean; readonly children: ReadonlyArray<ScriptRule | RuleBuilderRule> }
export type Rule = ScriptRule | RuleBuilderRule | IteratorRule;

function iterated({ target, indexVariable }: Iterates, children: string, more = ''): string {
  return `<properties version="${V}"><target>${esc(target)}</target><indexVariable>${indexVariable}</indexVariable><prefixSubstitutions><string>${esc(target)}</string></prefixSubstitutions><children>${children}</children>${more}</properties>`;
}

function plainStep(s: PlainStep, position: string): string {
  const head = `<name>${esc(s.name)}</name><sequenceNumber>${position}</sequenceNumber><enabled>true</enabled>`;
  if ('script' in s) return `<com.mirth.connect.plugins.javascriptstep.JavaScriptStep version="${V}">${head}<script>${esc(s.script)}</script></com.mirth.connect.plugins.javascriptstep.JavaScriptStep>`;
  const pair = 'org.apache.commons.lang3.tuple.ImmutablePair';
  const replacements = (s.replacements ?? []).map(([from, to]) => `<${pair}><left>${esc(from)}</left><right>${esc(to)}</right></${pair}>`).join('');
  const value = `<mapping>${esc(s.mapping)}</mapping><defaultValue>${esc(s.defaultValue ?? '')}</defaultValue><replacements>${replacements}</replacements>`;
  if ('segment' in s) return `<com.mirth.connect.plugins.messagebuilder.MessageBuilderStep version="${V}">${head}<messageSegment>${esc(s.segment)}</messageSegment>${value}</com.mirth.connect.plugins.messagebuilder.MessageBuilderStep>`;
  return `<com.mirth.connect.plugins.mapper.MapperStep version="${V}">${head}<variable>${esc(s.variable)}</variable>${value}<scope>${s.scope ?? 'CHANNEL'}</scope></com.mirth.connect.plugins.mapper.MapperStep>`;
}

function step(s: Step, i: number): string {
  if (!('children' in s)) return plainStep(s, String(i));
  const children = s.children.map((child, at) => plainStep(child, `${String(i)}-${String(at)}`)).join('');
  return `<com.mirth.connect.model.IteratorStep version="${V}"><name>${esc(s.name)}</name><sequenceNumber>${String(i)}</sequenceNumber><enabled>true</enabled>${iterated(s, children)}</com.mirth.connect.model.IteratorStep>`;
}

function steps(list: readonly Step[]): string {
  if (list.length === 0) return '<elements/>';
  return `<elements>${list.map((s, i) => `
  ${step(s, i)}`).join('')}
</elements>`;
}

function ruleHead(r: Rule, i: number, above = ''): string {
  return `<name>${esc(r.name)}</name><sequenceNumber>${above}${String(i)}</sequenceNumber><enabled>true</enabled><operator>${r.operator ?? (i === 0 ? 'NONE' : 'AND')}</operator>`;
}

function plainRule(r: ScriptRule | RuleBuilderRule, i: number, above = ''): string {
  const head = ruleHead(r, i, above);
  if ('script' in r) return `<com.mirth.connect.plugins.javascriptrule.JavaScriptRule version="${V}">${head}<script>${esc(r.script)}</script></com.mirth.connect.plugins.javascriptrule.JavaScriptRule>`;
  const values = r.values.map((value) => `<string>${esc(value)}</string>`).join('');
  return `<com.mirth.connect.plugins.rulebuilder.RuleBuilderRule version="${V}">${head}<field>${esc(r.field)}</field><condition>${r.condition}</condition><values>${values}</values></com.mirth.connect.plugins.rulebuilder.RuleBuilderRule>`;
}

function rule(r: Rule, i: number): string {
  if (!('children' in r)) return plainRule(r, i);
  const children = r.children.map((child, at) => plainRule(child, at, `${String(i)}-`)).join('');
  const more = `<intersectIterations>${String(r.intersectIterations)}</intersectIterations><breakEarly>true</breakEarly>`;
  return `<com.mirth.connect.model.IteratorRule version="${V}">${ruleHead(r, i)}${iterated(r, children, more)}</com.mirth.connect.model.IteratorRule>`;
}

function rules(list: readonly Rule[]): string {
  if (list.length === 0) return '<elements/>';
  return `<elements>${list.map((r, i) => `
  ${rule(r, i)}`).join('')}
</elements>`;
}

interface TransformerSpec {
  readonly inbound: DataType;
  readonly outbound: DataType;
  readonly steps?: readonly Step[];
  readonly delimited?: DelimitedOptions;
  readonly batchSplitType?: string;
  readonly outboundTemplate?: string;
}

function transformer(tag: string, t: TransformerSpec): string {
  const inProps = t.batchSplitType && t.inbound === 'HL7V2' ? hl7Props('inboundProperties', t.batchSplitType) : dataTypeProps('inboundProperties', t.inbound, t.delimited);
  return `<${tag} version="${V}">
${steps(t.steps ?? [])}
<inboundTemplate encoding="base64"></inboundTemplate>
<outboundTemplate encoding="base64">${Buffer.from(t.outboundTemplate ?? '').toString('base64')}</outboundTemplate>
<inboundDataType>${t.inbound}</inboundDataType>
<outboundDataType>${t.outbound}</outboundDataType>
${inProps}
${dataTypeProps('outboundProperties', t.outbound)}
</${tag}>`;
}

export interface Queue {
  readonly enabled: boolean;
  readonly retryCount?: number;
  readonly retryIntervalMillis?: number;
  readonly threadCount?: number;
  readonly threadAssignmentVariable?: string;
  readonly validateResponse?: boolean;
}

export function destProps(q?: Queue): string {
  return `<destinationConnectorProperties version="${V}"><queueEnabled>${String(q?.enabled ?? false)}</queueEnabled><sendFirst>false</sendFirst><retryIntervalMillis>${String(q?.retryIntervalMillis ?? 10000)}</retryIntervalMillis><regenerateTemplate>false</regenerateTemplate><retryCount>${String(q?.retryCount ?? 0)}</retryCount><rotate>false</rotate><includeFilterTransformer>false</includeFilterTransformer><threadCount>${String(q?.threadCount ?? 1)}</threadCount><threadAssignmentVariable>${q?.threadAssignmentVariable ?? ''}</threadAssignmentVariable><validateResponse>${String(q?.validateResponse ?? false)}</validateResponse>${RESOURCE_IDS}<queueBufferSize>1000</queueBufferSize><reattachAttachments>true</reattachAttachments></destinationConnectorProperties>`;
}

export interface SourceOptions {
  /** Response variable: 'None', 'Auto-generate (After source transformer)', 'Postprocessor', or a destination name. */
  readonly responseVariable?: string;
  readonly processBatch?: boolean;
}

function sourceProps(o?: SourceOptions): string {
  return `<sourceConnectorProperties version="${V}"><responseVariable>${esc(o?.responseVariable ?? 'Auto-generate (After source transformer)')}</responseVariable><respondAfterProcessing>true</respondAfterProcessing><processBatch>${String(o?.processBatch ?? false)}</processBatch><firstResponse>false</firstResponse><processingThreads>1</processingThreads>${RESOURCE_IDS}<queueBufferSize>1000</queueBufferSize></sourceConnectorProperties>`;
}

function pollProps(frequencyMs: number): string {
  return `<pollConnectorProperties version="${V}"><pollingType>INTERVAL</pollingType><pollOnStart>true</pollOnStart><pollingFrequency>${String(frequencyMs)}</pollingFrequency><pollingHour>0</pollingHour><pollingMinute>0</pollingMinute><cronJobs/><pollConnectorPropertiesAdvanced><weekly>true</weekly><inactiveDays><boolean>false</boolean><boolean>false</boolean><boolean>false</boolean><boolean>false</boolean><boolean>false</boolean><boolean>false</boolean><boolean>false</boolean><boolean>false</boolean></inactiveDays><dayOfMonth>1</dayOfMonth><allDay>true</allDay><startingHour>8</startingHour><startingMinute>0</startingMinute><endingHour>17</endingHour><endingMinute>0</endingMinute></pollConnectorPropertiesAdvanced></pollConnectorProperties>`;
}

function mllpMode(startHex = '0B', endHex = '1C0D'): string {
  return `<transmissionModeProperties class="com.mirth.connect.plugins.mllpmode.MLLPModeProperties"><pluginPointName>MLLP</pluginPointName><startOfMessageBytes>${startHex}</startOfMessageBytes><endOfMessageBytes>${endHex}</endOfMessageBytes><useMLLPv2>false</useMLLPv2><ackBytes>06</ackBytes><nackBytes>15</nackBytes><maxRetries>2</maxRetries></transmissionModeProperties>`;
}

function frameMode(startHex: string, endHex: string): string {
  return `<transmissionModeProperties class="com.mirth.connect.model.transmission.framemode.FrameModeProperties"><pluginPointName>Basic</pluginPointName><startOfMessageBytes>${startHex}</startOfMessageBytes><endOfMessageBytes>${endHex}</endOfMessageBytes></transmissionModeProperties>`;
}

export interface Connector {
  readonly name: string;
  readonly transportName: string;
  readonly properties: string;
  readonly inbound?: DataType;
  readonly outbound?: DataType;
  readonly steps?: readonly Step[];
  readonly rules?: readonly Rule[];
  readonly responseSteps?: readonly Step[];
  readonly delimited?: DelimitedOptions;
  readonly batchSplitType?: string;
  readonly outboundTemplate?: string;
  readonly enabled?: boolean;
}

export const tcpListener = (port: number, o?: SourceOptions & { startHex?: string; endHex?: string; basic?: boolean }): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'TCP Listener',
  properties: `<properties class="com.mirth.connect.connectors.tcp.TcpReceiverProperties" version="${V}"><pluginProperties/><listenerConnectorProperties version="${V}"><host>0.0.0.0</host><port>${String(port)}</port></listenerConnectorProperties>${sourceProps(o)}${o?.basic ? frameMode(o.startHex ?? '02', o.endHex ?? '03') : mllpMode(o?.startHex, o?.endHex)}<serverMode>true</serverMode><remoteAddress></remoteAddress><remotePort></remotePort><overrideLocalBinding>false</overrideLocalBinding><reconnectInterval>5000</reconnectInterval><receiveTimeout>0</receiveTimeout><bufferSize>65536</bufferSize><maxConnections>10</maxConnections><keepConnectionOpen>true</keepConnectionOpen><dataTypeBinary>false</dataTypeBinary><charsetEncoding>DEFAULT_ENCODING</charsetEncoding><respondOnNewConnection>0</respondOnNewConnection><responseAddress></responseAddress><responsePort></responsePort></properties>`,
});

export const tcpSender = (host: string, port: string, q?: Queue, template = '${message.encodedData}'): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'TCP Sender',
  properties: `<properties class="com.mirth.connect.connectors.tcp.TcpDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}${mllpMode()}<serverMode>false</serverMode><remoteAddress>${esc(host)}</remoteAddress><remotePort>${esc(port)}</remotePort><overrideLocalBinding>false</overrideLocalBinding><localAddress>0.0.0.0</localAddress><localPort>0</localPort><sendTimeout>5000</sendTimeout><bufferSize>65536</bufferSize><maxConnections></maxConnections><keepConnectionOpen>false</keepConnectionOpen><checkRemoteHost>false</checkRemoteHost><responseTimeout>5000</responseTimeout><ignoreResponse>false</ignoreResponse><queueOnResponseTimeout>true</queueOnResponseTimeout><dataTypeBinary>false</dataTypeBinary><charsetEncoding>DEFAULT_ENCODING</charsetEncoding><template>${esc(template)}</template></properties>`,
});

export const channelReader = (): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'Channel Reader',
  properties: `<properties class="com.mirth.connect.connectors.vm.VmReceiverProperties" version="${V}"><pluginProperties/>${sourceProps()}</properties>`,
});

export const channelWriter = (channelId: string, q?: Queue): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'Channel Writer',
  properties: `<properties class="com.mirth.connect.connectors.vm.VmDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}<channelId>${esc(channelId)}</channelId><channelTemplate>\${message.encodedData}</channelTemplate><mapVariables/></properties>`,
});

export const httpListener = (port: number, o?: SourceOptions & { contentType?: string }): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'HTTP Listener',
  properties: `<properties class="com.mirth.connect.connectors.http.HttpReceiverProperties" version="${V}"><pluginProperties><com.mirth.connect.plugins.httpauth.NoneHttpAuthProperties version="${V}"><authType>NONE</authType></com.mirth.connect.plugins.httpauth.NoneHttpAuthProperties></pluginProperties><listenerConnectorProperties version="${V}"><host>0.0.0.0</host><port>${String(port)}</port></listenerConnectorProperties>${sourceProps(o)}<xmlBody>false</xmlBody><parseMultipart>true</parseMultipart><includeMetadata>false</includeMetadata><binaryMimeTypes>application/.*(?&lt;!json|xml)$|image/.*|video/.*|audio/.*</binaryMimeTypes><binaryMimeTypesRegex>true</binaryMimeTypesRegex><responseContentType>${esc(o?.contentType ?? 'text/plain')}</responseContentType><responseDataTypeBinary>false</responseDataTypeBinary><responseStatusCode></responseStatusCode><responseHeaders class="linked-hash-map"/><responseHeadersVariable></responseHeadersVariable><useResponseHeadersVariable>false</useResponseHeadersVariable><charset>UTF-8</charset><contextPath></contextPath><timeout>30000</timeout><staticResources/></properties>`,
});

function stringListMap(tag: string, entries: Readonly<Record<string, string>>): string {
  const keys = Object.keys(entries);
  if (keys.length === 0) return `<${tag} class="linked-hash-map"/>`;
  return `<${tag} class="linked-hash-map">${keys.map((k) => `<entry><string>${esc(k)}</string><list><string>${esc(entries[k]!)}</string></list></entry>`).join('')}</${tag}>`;
}

export interface HttpSenderOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly parameters?: Readonly<Record<string, string>>;
  readonly basicAuth?: { readonly username: string; readonly password: string };
  readonly content?: string;
  readonly contentType?: string;
}

export const httpSender = (url: string, q?: Queue, o?: HttpSenderOptions): Pick<Connector, 'transportName' | 'properties'> => {
  const headers = stringListMap('headers', o?.headers ?? {});
  const params = stringListMap('parameters', o?.parameters ?? {});
  return {
    transportName: 'HTTP Sender',
    properties: `<properties class="com.mirth.connect.connectors.http.HttpDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}<host>${esc(url)}</host><useProxyServer>false</useProxyServer><proxyAddress></proxyAddress><proxyPort></proxyPort><method>${o?.method ?? 'post'}</method>${headers}${params}<useHeadersVariable>false</useHeadersVariable><headersVariable></headersVariable><useParametersVariable>false</useParametersVariable><parametersVariable></parametersVariable><responseXmlBody>false</responseXmlBody><responseParseMultipart>true</responseParseMultipart><responseIncludeMetadata>false</responseIncludeMetadata><responseBinaryMimeTypes>application/.*(?&lt;!json|xml)$|image/.*|video/.*|audio/.*</responseBinaryMimeTypes><responseBinaryMimeTypesRegex>true</responseBinaryMimeTypesRegex><multipart>false</multipart><useAuthentication>${String(o?.basicAuth !== undefined)}</useAuthentication><authenticationType>Basic</authenticationType><usePreemptiveAuthentication>${String(o?.basicAuth !== undefined)}</usePreemptiveAuthentication><username>${esc(o?.basicAuth?.username ?? '')}</username><password>${esc(o?.basicAuth?.password ?? '')}</password><content>${esc(o?.content ?? '${message.encodedData}')}</content><contentType>${esc(o?.contentType ?? 'application/json')}</contentType><dataTypeBinary>false</dataTypeBinary><charset>UTF-8</charset><socketTimeout>30000</socketTimeout></properties>`,
  };
};

export const jsWriter = (script: string, q?: Queue): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'JavaScript Writer',
  properties: `<properties class="com.mirth.connect.connectors.js.JavaScriptDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}<script>${esc(script)}</script></properties>`,
});

export const jsReader = (script: string, pollMs: number): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'JavaScript Reader',
  properties: `<properties class="com.mirth.connect.connectors.js.JavaScriptReceiverProperties" version="${V}"><pluginProperties/>${pollProps(pollMs)}${sourceProps({ responseVariable: 'None' })}<script>${esc(script)}</script></properties>`,
});

export interface FileReaderOptions {
  readonly scheme?: 'FILE' | 'SFTP' | 'FTP';
  readonly host: string;
  readonly fileFilter?: string;
  readonly regex?: boolean;
  readonly moveToDirectory?: string;
  /** Mirth's "After Processing Action"; MOVE when moveToDirectory is set, DELETE otherwise. */
  readonly afterProcessingAction?: 'NONE' | 'MOVE' | 'DELETE';
  readonly username?: string;
  readonly password?: string;
  readonly processBatch?: boolean;
  readonly pollMs?: number;
}

export const fileReader = (o: FileReaderOptions): Pick<Connector, 'transportName' | 'properties'> => {
  const scheme = o.scheme ?? 'FILE';
  const schemeProps = scheme === 'SFTP'
    ? `<schemeProperties class="com.mirth.connect.connectors.file.SftpSchemeProperties"><passwordAuth>true</passwordAuth><keyAuth>false</keyAuth><keyFile></keyFile><passPhrase></passPhrase><hostKeyChecking>no</hostKeyChecking><knownHostsFile></knownHostsFile><configurationSettings class="linked-hash-map"/></schemeProperties>`
    : '';
  return {
    transportName: 'File Reader',
    properties: `<properties class="com.mirth.connect.connectors.file.FileReceiverProperties" version="${V}"><pluginProperties/>${pollProps(o.pollMs ?? 1000)}${sourceProps({ responseVariable: 'None', processBatch: o.processBatch ?? false })}<scheme>${scheme}</scheme>${schemeProps}<host>${esc(o.host)}</host><fileFilter>${esc(o.fileFilter ?? '*')}</fileFilter><regex>${String(o.regex ?? false)}</regex><directoryRecursion>false</directoryRecursion><ignoreDot>true</ignoreDot><anonymous>${String(o.username === undefined)}</anonymous><username>${esc(o.username ?? 'anonymous')}</username><password>${esc(o.password ?? 'anonymous')}</password><timeout>10000</timeout><secure>true</secure><passive>true</passive><validateConnection>true</validateConnection><afterProcessingAction>${o.afterProcessingAction ?? (o.moveToDirectory ? 'MOVE' : 'DELETE')}</afterProcessingAction><moveToDirectory>${esc(o.moveToDirectory ?? '')}</moveToDirectory><moveToFileName></moveToFileName><errorReadingAction>NONE</errorReadingAction><errorResponseAction>AFTER_PROCESSING</errorResponseAction><errorMoveToDirectory></errorMoveToDirectory><errorMoveToFileName></errorMoveToFileName><checkFileAge>false</checkFileAge><fileAge>1000</fileAge><fileSizeMinimum>0</fileSizeMinimum><fileSizeMaximum></fileSizeMaximum><ignoreFileSizeMaximum>true</ignoreFileSizeMaximum><sortBy>date</sortBy><binary>false</binary><charsetEncoding>DEFAULT_ENCODING</charsetEncoding></properties>`,
  };
};

const DICOM_TLS_OFF = '<keyPW></keyPW><keyStore></keyStore><keyStorePW></keyStorePW><noClientAuth>true</noClientAuth><nossl2>true</nossl2><tls>notls</tls><trustStore></trustStore><trustStorePW></trustStorePW>';

export const dicomListener = (port: number, dest: string, aeTitle: string): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'DICOM Listener',
  properties: `<properties class="com.mirth.connect.connectors.dimse.DICOMReceiverProperties" version="${V}"><pluginProperties/><listenerConnectorProperties version="${V}"><host>0.0.0.0</host><port>${String(port)}</port></listenerConnectorProperties>${sourceProps({ responseVariable: 'None' })}<applicationEntity>${esc(aeTitle)}</applicationEntity><localHost></localHost><localPort></localPort><localApplicationEntity></localApplicationEntity><soCloseDelay>50</soCloseDelay><releaseTo>5</releaseTo><requestTo>5</requestTo><idleTo>60</idleTo><reaper>10</reaper><rspDelay>0</rspDelay><pdv1>false</pdv1><sndpdulen>16</sndpdulen><rcvpdulen>16</rcvpdulen><async>0</async><bigEndian>false</bigEndian><bufSize>1</bufSize><defts>false</defts><dest>${esc(dest)}</dest><nativeData>false</nativeData><sorcvbuf>0</sorcvbuf><sosndbuf>0</sosndbuf><tcpDelay>true</tcpDelay>${DICOM_TLS_OFF}</properties>`,
});

/** `${DICOMMESSAGE}` is Mirth's default DICOM Sender template. */
export const dicomSender = (host: string, port: string, calledAe: string, callingAe: string, q?: Queue): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'DICOM Sender',
  properties: `<properties class="com.mirth.connect.connectors.dimse.DICOMDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}<host>${esc(host)}</host><port>${esc(port)}</port><applicationEntity>${esc(calledAe)}</applicationEntity><localHost></localHost><localPort></localPort><localApplicationEntity>${esc(callingAe)}</localApplicationEntity><template>\${DICOMMESSAGE}</template><acceptTo>5000</acceptTo><async>0</async><bufSize>1</bufSize><connectTo>0</connectTo><priority>med</priority><passcode></passcode><pdv1>false</pdv1><rcvpdulen>16</rcvpdulen><reaper>10</reaper><releaseTo>5</releaseTo><rspTo>60</rspTo><shutdownDelay>1000</shutdownDelay><sndpdulen>16</sndpdulen><soCloseDelay>50</soCloseDelay><sorcvbuf>0</sorcvbuf><sosndbuf>0</sosndbuf><stgcmt>false</stgcmt><tcpDelay>true</tcpDelay><ts1>false</ts1><uidnegrsp>false</uidnegrsp><username></username>${DICOM_TLS_OFF}</properties>`,
});

export interface DbOptions {
  readonly driver: string;
  readonly url: string;
  readonly username: string;
  readonly password: string;
}

export const dbReader = (db: DbOptions, select: string, update: string, pollMs = 1000): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'Database Reader',
  properties: `<properties class="com.mirth.connect.connectors.jdbc.DatabaseReceiverProperties" version="${V}"><pluginProperties/>${pollProps(pollMs)}${sourceProps({ responseVariable: 'None' })}<driver>${esc(db.driver)}</driver><url>${esc(db.url)}</url><username>${esc(db.username)}</username><password>${esc(db.password)}</password><select>${esc(select)}</select><update>${esc(update)}</update><useScript>false</useScript><aggregateResults>false</aggregateResults><cacheResults>true</cacheResults><keepConnectionOpen>true</keepConnectionOpen><updateMode>3</updateMode><retryCount>3</retryCount><retryInterval>10000</retryInterval><fetchSize>1000</fetchSize><encoding>DEFAULT_ENCODING</encoding></properties>`,
});

export const dbWriter = (db: DbOptions, query: string, q?: Queue): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'Database Writer',
  properties: `<properties class="com.mirth.connect.connectors.jdbc.DatabaseDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}<driver>${esc(db.driver)}</driver><url>${esc(db.url)}</url><username>${esc(db.username)}</username><password>${esc(db.password)}</password><query>${esc(query)}</query><useScript>false</useScript></properties>`,
});

export interface SmtpOptions {
  readonly host: string;
  readonly port: string;
  readonly to: string;
  readonly from: string;
  readonly subject: string;
  readonly body: string;
}

export const smtpSender = (o: SmtpOptions, q?: Queue): Pick<Connector, 'transportName' | 'properties'> => ({
  transportName: 'SMTP Sender',
  properties: `<properties class="com.mirth.connect.connectors.smtp.SmtpDispatcherProperties" version="${V}"><pluginProperties/>${destProps(q)}<smtpHost>${esc(o.host)}</smtpHost><smtpPort>${esc(o.port)}</smtpPort><overrideLocalBinding>false</overrideLocalBinding><localAddress>0.0.0.0</localAddress><localPort>0</localPort><timeout>5000</timeout><encryption>none</encryption><authentication>false</authentication><username></username><password></password><to>${esc(o.to)}</to><from>${esc(o.from)}</from><cc></cc><bcc></bcc><replyTo></replyTo><headers class="linked-hash-map"/><headersVariable></headersVariable><isUseHeadersVariable>false</isUseHeadersVariable><subject>${esc(o.subject)}</subject><charsetEncoding>UTF-8</charsetEncoding><html>false</html><body>${esc(o.body)}</body><attachments/><attachmentsVariable></attachmentsVariable><isUseAttachmentsVariable>false</isUseAttachmentsVariable></properties>`,
});

export interface MetaDataColumn { readonly name: string; readonly type: 'STRING' | 'NUMBER' | 'BOOLEAN' | 'TIMESTAMP'; readonly mappingName: string }

export interface ChannelSpec {
  readonly id: string;
  readonly name: string;
  readonly source: Connector;
  readonly destinations: readonly Connector[];
  readonly preprocessor?: string;
  readonly postprocessor?: string;
  readonly deploy?: string;
  readonly metaDataColumns?: readonly MetaDataColumn[];
  readonly storageMode?: 'DEVELOPMENT' | 'PRODUCTION' | 'RAW' | 'METADATA' | 'DISABLED';
  /** Mirth 4.x keeps a channel's enabled flag in exportData/metadata, not on the channel element. */
  readonly enabled?: boolean;
}

function connectorXml(c: Connector, metaDataId: number, mode: 'SOURCE' | 'DESTINATION', channelInbound: DataType): string {
  const inbound = c.inbound ?? channelInbound;
  const outbound = c.outbound ?? inbound;
  const tSpec: TransformerSpec = {
    inbound, outbound,
    ...(c.steps ? { steps: c.steps } : {}),
    ...(c.delimited ? { delimited: c.delimited } : {}),
    ...(c.batchSplitType ? { batchSplitType: c.batchSplitType } : {}),
    ...(c.outboundTemplate ? { outboundTemplate: c.outboundTemplate } : {}),
  };
  const tag = mode === 'SOURCE' ? 'sourceConnector' : 'connector';
  const response = mode === 'DESTINATION'
    ? transformer('responseTransformer', { inbound: outbound, outbound, ...(c.responseSteps ? { steps: c.responseSteps } : {}) })
    : '';
  return `<${tag} version="${V}">
<metaDataId>${String(metaDataId)}</metaDataId>
<name>${esc(c.name)}</name>
${c.properties}
${transformer('transformer', tSpec)}
${response}
<filter version="${V}">${rules(c.rules ?? [])}</filter>
<transportName>${esc(c.transportName)}</transportName>
<mode>${mode}</mode>
<enabled>${String(c.enabled ?? true)}</enabled>
<waitForPrevious>true</waitForPrevious>
</${tag}>`;
}

export function channelXml(spec: ChannelSpec): string {
  const inbound = spec.source.inbound ?? 'HL7V2';
  const columns = spec.metaDataColumns ?? [];
  const columnsXml = columns.length === 0
    ? '<metaDataColumns/>'
    : `<metaDataColumns>${columns.map((c) => `<metaDataColumn><name>${esc(c.name)}</name><type>${c.type}</type><mappingName>${esc(c.mappingName)}</mappingName></metaDataColumn>`).join('')}</metaDataColumns>`;
  return `<channel version="${V}">
<id>${spec.id}</id>
<nextMetaDataId>${String(spec.destinations.length + 1)}</nextMetaDataId>
<name>${esc(spec.name)}</name>
<description></description>
<revision>1</revision>
${connectorXml({ ...spec.source, name: 'sourceConnector' }, 0, 'SOURCE', inbound)}
<destinationConnectors>
${spec.destinations.map((d, i) => connectorXml(d, i + 1, 'DESTINATION', d.inbound ?? spec.source.outbound ?? inbound)).join('\n')}
</destinationConnectors>
<preprocessingScript>${esc(spec.preprocessor ?? '// Modify the message variable below to pre process data\nreturn message;')}</preprocessingScript>
<postprocessingScript>${esc(spec.postprocessor ?? '// This script executes once after a message has been processed\nreturn;')}</postprocessingScript>
<deployScript>${esc(spec.deploy ?? '// This script executes once when the channel is deployed\nreturn;')}</deployScript>
<undeployScript>${esc('// This script executes once when the channel is undeployed\nreturn;')}</undeployScript>
<properties version="${V}">
<clearGlobalChannelMap>true</clearGlobalChannelMap>
<messageStorageMode>${spec.storageMode ?? 'DEVELOPMENT'}</messageStorageMode>
<encryptData>false</encryptData><encryptAttachments>false</encryptAttachments><encryptCustomMetaData>false</encryptCustomMetaData>
<removeContentOnCompletion>false</removeContentOnCompletion><removeOnlyFilteredOnCompletion>false</removeOnlyFilteredOnCompletion><removeAttachmentsOnCompletion>false</removeAttachmentsOnCompletion>
<initialState>STARTED</initialState>
<storeAttachments>false</storeAttachments>
${columnsXml}
<attachmentProperties version="${V}"><type>None</type><properties/></attachmentProperties>
${RESOURCE_IDS}
</properties>
<exportData><metadata><enabled>${String(spec.enabled ?? true)}</enabled><lastModified><time>1790000000000</time><timezone>America/New_York</timezone></lastModified><pruningSettings><pruneMetaDataDays>30</pruneMetaDataDays><archiveEnabled>false</archiveEnabled><pruneErroredMessages>false</pruneErroredMessages></pruningSettings></metadata></exportData>
</channel>`;
}

/** Mirth: Channels > Export Channel. */
export function channelExport(spec: ChannelSpec): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${channelXml(spec)}`;
}

export interface CodeTemplate { readonly id: string; readonly name: string; readonly code: string }
export interface CodeTemplateLibrary { readonly id: string; readonly name: string; readonly enabledChannelIds: readonly string[]; readonly templates: readonly CodeTemplate[] }

const ALL_CONTEXTS = ['GLOBAL_DEPLOY', 'GLOBAL_UNDEPLOY', 'GLOBAL_PREPROCESSOR', 'GLOBAL_POSTPROCESSOR', 'CHANNEL_DEPLOY', 'CHANNEL_UNDEPLOY', 'CHANNEL_PREPROCESSOR', 'CHANNEL_POSTPROCESSOR', 'CHANNEL_ATTACHMENT', 'CHANNEL_BATCH', 'SOURCE_RECEIVER', 'SOURCE_FILTER_TRANSFORMER', 'DESTINATION_FILTER_TRANSFORMER', 'DESTINATION_DISPATCHER', 'DESTINATION_RESPONSE_TRANSFORMER'];

function libraryXml(lib: CodeTemplateLibrary): string {
  return `<codeTemplateLibrary version="${V}">
<id>${lib.id}</id><name>${esc(lib.name)}</name><revision>1</revision><lastModified><time>1790000000000</time><timezone>GMT</timezone></lastModified><description></description>
<includeNewChannels>false</includeNewChannels>
<enabledChannelIds>${lib.enabledChannelIds.map((c) => `<string>${c}</string>`).join('')}</enabledChannelIds>
<disabledChannelIds/>
<codeTemplates>${lib.templates.map((t) => `
<codeTemplate version="${V}"><id>${t.id}</id><name>${esc(t.name)}</name><revision>1</revision><lastModified><time>1790000000000</time><timezone>GMT</timezone></lastModified><contextSet><delegate>${ALL_CONTEXTS.map((c) => `<contextType>${c}</contextType>`).join('')}</delegate></contextSet><properties class="com.mirth.connect.model.codetemplates.BasicCodeTemplateProperties"><type>FUNCTION</type><code>${esc(t.code)}</code></properties></codeTemplate>`).join('')}
</codeTemplates>
</codeTemplateLibrary>`;
}

/** Mirth: Settings > Backup Config. */
export function serverBackup(channels: readonly ChannelSpec[], libraries: readonly CodeTemplateLibrary[] = []): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<serverConfiguration version="${V}">
<date>2026-11-10 12:00:00</date>
<channelGroups/>
<channels>
${channels.map(channelXml).join('\n')}
</channels>
<channelTags/>
<users/>
<alerts/>
<codeTemplateLibraries>
${libraries.map(libraryXml).join('\n')}
</codeTemplateLibraries>
<serverSettings/>
<updateSettings version="${V}"/>
<globalScripts/>
<pluginProperties/>
<resourceProperties version="${V}"/>
<channelDependencies/>
<configurationMap/>
</serverConfiguration>`;
}
