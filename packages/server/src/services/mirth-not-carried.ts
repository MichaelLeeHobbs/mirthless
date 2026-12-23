// Mirth settings GalvaniGraph has no equivalent of (D-301): named in the preview, and holding the
// channel where running without them would lose or change data nobody chose to.

import { isPlainObject, serverTimeZone } from '@galvanigraph/core-util';
import { connectorType } from './mirth-connectors.js';
import { scriptElements } from './mirth-elements.js';
import { filterOf } from './mirth-steps.js';
import { destinationGroup, getBoolean, getNestedRecord, getString, sourceGroup, stringEntries, toRecordList } from './mirth-xml.js';

/** Mirth's name for the channel's attachment handler, or null when it has none that does anything. */
function attachmentHandler(mirthChannel: Record<string, unknown>): string | null {
  const props = getNestedRecord(getNestedRecord(mirthChannel, 'properties') ?? {}, 'attachmentProperties') ?? {};
  const className = getString(props, 'className') ?? '';
  const type = getString(props, 'type') ?? className.slice(className.lastIndexOf('.') + 1);
  const script = stringEntries(props['properties']).find(([key]) => key === 'javascript.script')?.[1];
  if (type === '' || type === 'None' || (type.startsWith('JavaScript') && script !== undefined && isMirthDefaultScript(script))) return null;
  return type;
}

/** Those that only take parts of the message out, which Mirth puts back when it sends it. */
const EXTRACTS_ONLY = /^(?:Regex|DICOM|Entire Message|Identity|Passthru)/;

export function attachmentWarnings(mirthChannel: Record<string, unknown>, channelName: string): string[] {
  const handler = attachmentHandler(mirthChannel);
  return handler === null ? []
    : [`Channel "${channelName}": its attachment handler (${handler}) is not carried; GalvaniGraph keeps attachments inside the message, where scripts see them and storage holds them`];
}

/** `destinations`: those Mirth sends to. */
export function attachmentHolds(mirthChannel: Record<string, unknown>, destinations: readonly Record<string, unknown>[]): string[] {
  const handler = attachmentHandler(mirthChannel);
  if (handler === null) return [];
  const holds: string[] = [];
  if (!EXTRACTS_ONLY.test(handler)) holds.push(`its ${handler} attachment handler can change the message before it is processed, and does not run here`);
  for (const dest of destinations) {
    const props = destinationGroup(getNestedRecord(dest, 'properties') ?? {}) ?? {};
    if (!getBoolean(props, 'reattachAttachments', true)) {
      holds.push(`Mirth sends "${getString(dest, 'name') ?? ''}" the message without its attachments, and it would get them here`);
    }
  }
  return holds;
}

interface ConnectorPlugin {
  /** The last part of its Mirth class. */
  readonly name: string;
  readonly settings: Record<string, unknown>;
}

const NO_SIGN_IN = 'NoneHttpAuthProperties';
const BASIC_SIGN_IN = 'BasicHttpAuthProperties';
const DIGEST_SIGN_IN = 'DigestHttpAuthProperties';
const SIGN_IN_PLUGIN = /^(\w+)HttpAuthProperties$/;

/** Mirth keeps a listener's sign-in, and what an extension such as its TLS manager adds, here rather than in the connector's own settings. */
function activePlugins(propsNode: Record<string, unknown>): readonly ConnectorPlugin[] {
  return Object.entries(getNestedRecord(propsNode, 'pluginProperties') ?? {})
    .filter(([key]) => !key.startsWith('@_'))
    .flatMap(([key, value]) => [value].flat().map((node) => ({
      name: key.slice(key.lastIndexOf('.') + 1),
      settings: isPlainObject(node) ? node : {},
    })))
    .filter(({ name, settings }) => name !== NO_SIGN_IN && getBoolean(settings, 'enabled', true));
}

interface Login {
  readonly username: string;
  readonly password: string;
}

/** Mirth fills a reference in a login at each request, and reads the header as ISO-8859-1, where GalvaniGraph's listener takes the text as written and reads UTF-8. */
const PLAIN_LOGIN_TEXT = /^(?!.*\$[!{A-Za-z_])[\x20-\x7e]+$/;

/** GalvaniGraph's listener has one login, which it refuses to deploy with a part missing. */
function onlyLogin(settings: ConnectorPlugin['settings']): Login | null {
  if (getBoolean(settings, 'isUseCredentialsVariable', false)) return null;
  const logins = stringEntries(settings['credentials']);
  const [username, password] = logins[0] ?? ['', ''];
  return logins.length === 1 && PLAIN_LOGIN_TEXT.test(username) && PLAIN_LOGIN_TEXT.test(password) ? { username, password } : null;
}

/** Mirth writes the names of a set as elements named after their Java type. */
function namesIn(set: unknown): readonly string[] {
  return Object.entries(isPlainObject(set) ? set : {}).filter(([key]) => !key.startsWith('@_')).flatMap(([, value]) => [value].flat().map(String));
}

/** With none listed, Mirth leaves the choice out of what it asks, and takes the usual one. */
function offers(set: unknown, usual: string): boolean {
  const names = namesIn(set);
  return names.length === 0 || names.includes(usual);
}

function carriedSignIn({ name, settings }: ConnectorPlugin): Record<string, unknown> | null {
  const login = name === BASIC_SIGN_IN || name === DIGEST_SIGN_IN ? onlyLogin(settings) : null;
  if (login === null || name === BASIC_SIGN_IN) return login && { type: 'BASIC', ...login };
  const realm = getString(settings, 'realm') ?? '';
  const isCarried = PLAIN_LOGIN_TEXT.test(realm) && !/["\\]/.test(realm) && offers(settings['algorithms'], 'MD5') && offers(settings['qopModes'], 'AUTH');
  return isCarried ? { type: 'DIGEST', ...login, realm, algorithm: 'MD5' } : null;
}

export function httpListenerAuth(propsNode: Record<string, unknown>): Record<string, unknown> {
  const auth = activePlugins(propsNode).map(carriedSignIn).find((carried) => carried !== null);
  return auth === undefined ? {} : { auth };
}

/** Never says who may sign in or how: the settings hold credentials. */
function pluginLoss(plugin: ConnectorPlugin, isHttpListener: boolean): string {
  if (isHttpListener && plugin.name === BASIC_SIGN_IN) {
    return 'the Basic sign-in it asks callers for (GalvaniGraph carries only one login, in ASCII characters and without a reference)';
  }
  if (isHttpListener && plugin.name === DIGEST_SIGN_IN) {
    return 'the Digest sign-in it asks callers for (GalvaniGraph carries only one login and a realm, in ASCII characters and without a reference, with the algorithm MD5 and the protection "auth")';
  }
  const signIn = SIGN_IN_PLUGIN.exec(plugin.name)?.[1];
  return signIn === undefined
    ? `the settings of the Mirth plugin ${plugin.name}, which can hold its TLS`
    : `the ${signIn} sign-in it asks callers for`;
}

function pluginLosses(propsNode: Record<string, unknown>, isHttpListener: boolean): readonly string[] {
  return activePlugins(propsNode).filter((plugin) => !isHttpListener || carriedSignIn(plugin) === null).map((plugin) => pluginLoss(plugin, isHttpListener));
}

export function pluginHold(propsNode: Record<string, unknown>, connector: string, isHttpListener = false): string | null {
  const losses = pluginLosses(propsNode, isHttpListener);
  return losses.length === 0 ? null : `its ${connector} would run without ${losses.join(' and ')}`;
}

export function pluginWarnings(propsNode: Record<string, unknown>, connector: string, channelName: string, isHttpListener = false): string[] {
  const losses = pluginLosses(propsNode, isHttpListener);
  return losses.length === 0 ? []
    : [`Channel "${channelName}": the ${connector} is imported without ${losses.join(' and ')}; set up the same protection here before it runs`];
}

const MIRTH_ACK_DEFAULTS: Readonly<Record<string, string>> = {
  segmentDelimiter: '\\r',
  successfulACKCode: 'AA',
  successfulACKMessage: '',
  errorACKCode: 'AE',
  errorACKMessage: 'An Error Occurred Processing Message.',
  rejectedACKCode: 'AR',
  rejectedACKMessage: 'Message Rejected.',
  msh15ACKAccept: 'false',
};

function hasEnabledRule(sourceConnector: Record<string, unknown>): boolean {
  const filter = filterOf(sourceConnector);
  return filter !== null && scriptElements(filter, 'rules', 'rule').some(({ node }) => getBoolean(node, 'enabled', true));
}

/** Mirth uses these settings only where it generates the answer itself, and only a TCP listener here answers with one. */
export function ackWarnings(sourceConnector: Record<string, unknown>, channelName: string): string[] {
  const transformer = getNestedRecord(sourceConnector, 'transformer') ?? {};
  const source = sourceGroup(getNestedRecord(sourceConnector, 'properties') ?? {}) ?? {};
  const respondFrom = getString(source, 'responseVariable') ?? '';
  if (connectorType(sourceConnector) !== 'TCP_MLLP') return [];
  if (getString(transformer, 'inboundDataType') !== 'HL7V2' || !respondFrom.startsWith('Auto-generate')) return [];
  const ack = getNestedRecord(getNestedRecord(transformer, 'inboundProperties') ?? {}, 'responseGenerationProperties') ?? {};
  const changed = Object.entries(MIRTH_ACK_DEFAULTS).flatMap(([key, usual]) => {
    const value = getString(ack, key) ?? usual;
    return value === usual ? [] : [`${key} "${value}"`];
  });
  const warnings = changed.length === 0 ? []
    : [`Channel "${channelName}": its acknowledgement settings are not carried (${changed.join(', ')}); GalvaniGraph answers AA or AE in its own form. Build another answer in a postprocessor`];
  const rejected = getString(ack, 'rejectedACKCode') ?? 'AR';
  if (respondFrom !== 'Auto-generate (Before processing)' && rejected !== 'AA' && hasEnabledRule(sourceConnector)) {
    warnings.push(`Channel "${channelName}": a filtered message is answered ${rejected} in Mirth and AA here`);
  }
  return warnings;
}

/** A Mirth attachment is sent as its text for these types, and for any other decoded from base64. A type filled per message can be either. */
function isTextAttachment(mimeType: string): boolean {
  if (mimeType.includes('$')) return false;
  return !mimeType.includes('/') || mimeType.startsWith('text/') || mimeType.toLowerCase() === 'application/xml';
}

interface SmtpAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly content: string;
}

function smtpAttachments(propsNode: Record<string, unknown>): readonly SmtpAttachment[] {
  if (getBoolean(propsNode, 'isUseAttachmentsVariable', false)) return [];
  const list = propsNode['attachments'];
  if (!isPlainObject(list)) return [];
  return Object.values(list).flatMap(toRecordList).map((a) => {
    const mimeType = getString(a, 'mimeType') ?? '';
    return { filename: getString(a, 'name') ?? '', mimeType: /[/$]/.test(mimeType) ? mimeType : 'text/plain', content: getString(a, 'content') ?? '' };
  });
}

export function smtpTextAttachments(propsNode: Record<string, unknown>): readonly SmtpAttachment[] {
  return smtpAttachments(propsNode).filter((a) => isTextAttachment(a.mimeType));
}

/** What an email would go out without. */
function smtpLosses(propsNode: Record<string, unknown>): readonly string[] {
  const headers = getBoolean(propsNode, 'isUseHeadersVariable', false)
    ? [`the headers in the map variable "${getString(propsNode, 'headersVariable') ?? ''}"`]
    : stringEntries(propsNode['headers']).map(([name]) => `the header ${name}`);
  const attachments = getBoolean(propsNode, 'isUseAttachmentsVariable', false)
    ? [`the attachments in the map variable "${getString(propsNode, 'attachmentsVariable') ?? ''}"`]
    : smtpAttachments(propsNode).filter((a) => !isTextAttachment(a.mimeType))
      .map((a) => `the attachment "${a.filename}" (${a.mimeType}, which Mirth decodes from base64)`);
  return [...headers, ...attachments];
}

export function smtpHold(propsNode: Record<string, unknown>, destination: string): string | null {
  const losses = smtpLosses(propsNode);
  return losses.length === 0 ? null : `the SMTP Sender "${destination}" would lose ${losses.join(', ')}`;
}

export function smtpWarnings(propsNode: Record<string, unknown>, destination: string, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the SMTP Sender "${destination}"`;
  const warnings: string[] = [];
  const losses = smtpLosses(propsNode);
  if (losses.length > 0) warnings.push(`${prefix} sends ${losses.join(', ')} in Mirth, which GalvaniGraph's SMTP connector cannot send`);
  const charset = (getString(propsNode, 'charsetEncoding') ?? '').trim();
  if (!['', 'DEFAULT_ENCODING', 'UTF-8'].includes(charset.toUpperCase())) warnings.push(`${prefix} writes ${charset} in Mirth; GalvaniGraph's emails are UTF-8`);
  if ((getString(propsNode, 'replyTo') ?? '').trim() !== '') warnings.push(`${prefix} has a reply-to address, which GalvaniGraph's SMTP connector does not have; replies go to the From address`);
  return warnings;
}

const NOT_SECTIONS: ReadonlySet<string> = new Set(['date', 'channels', 'channel', 'codeTemplateLibraries', 'globalScripts']);

const SECTION_NAMES: Readonly<Record<string, string>> = {
  channelGroups: 'channel groups',
  channelTags: 'channel tags',
  serverSettings: 'server settings',
  updateSettings: 'update settings',
  pluginProperties: 'plugin settings',
  resourceProperties: 'resources',
  channelDependencies: 'channel dependencies',
  configurationMap: 'configuration map',
};

function hasContent(node: unknown): boolean {
  if (Array.isArray(node)) return node.length > 0;
  if (isPlainObject(node)) return Object.keys(node).some((key) => !key.startsWith('@_'));
  return node !== undefined && node !== null && node !== '';
}

function sectionsOf(node: Record<string, unknown>, except: ReadonlySet<string>): readonly string[] {
  return Object.entries(node)
    .filter(([key, value]) => !key.startsWith('@_') && !except.has(key) && hasContent(value))
    .map(([key]) => key);
}

/** Names only: the sections hold credentials. */
export function backupWarnings(serverConfiguration: Record<string, unknown>): string[] {
  const sections = sectionsOf(serverConfiguration, NOT_SECTIONS).map((key) => SECTION_NAMES[key] ?? key);
  const scripts = globalScripts(serverConfiguration).map(([name]) => name);
  return [
    ...(sections.length > 0 ? [`These sections of the backup are not imported; set up what you need of them here: ${sections.join(', ')}`] : []),
    ...(scripts.length > 0 ? [`The backup's global scripts are not imported (${scripts.join(', ')}); add them under Global Scripts, where they run for every channel of this server`] : []),
  ];
}

/** Those that do something, by name. */
function globalScripts(serverConfiguration: Record<string, unknown>): ReadonlyArray<readonly [string, string]> {
  return stringEntries(serverConfiguration['globalScripts']).filter(([, script]) => !isMirthDefaultScript(script));
}

export function backupHolds(serverConfiguration: Record<string, unknown>): string[] {
  return globalScripts(serverConfiguration).some(([name]) => name === 'Preprocessor')
    ? ['the global preprocessor of the Mirth server is not imported, so its messages would be processed as received']
    : [];
}

/**
 * The scripts Mirth puts in every new channel and server, which do nothing: `return;`, and the
 * preprocessor's `return message;` (Mirth's name for the raw message, which GalvaniGraph does not have).
 */
export function isMirthDefaultScript(script: string): boolean {
  const code = script.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  return code === '' || code === 'return;' || code === 'return message;';
}

const CARRIED_EXPORT_DATA: ReadonlySet<string> = new Set(['metadata', 'codeTemplateLibraries']);

/** What a Mirth script reads the clock, or a date without a zone, with. */
const USES_LOCAL_TIME = /\bDateUtil\b|\bnew\s+Date\b|\bDate\.parse\b|\bSimpleDateFormat\b|\bjava\.(?:util\.(?:Date|Calendar)|sql\.(?:Date|Timestamp)|time)\b|\b(?:GregorianCalendar|FastDateFormat|DateFormatUtils)\b|\borg\.joda\.time\b|\bCalendar\.getInstance\b/;

/** Mirth's scripts and these ones both use the zone of their server, and an export does not say which that was. */
export function timeZoneWarnings(scripts: readonly string[]): string[] {
  if (!scripts.some((script) => USES_LOCAL_TIME.test(script))) return [];
  return [`Scripts of this file use local dates and times. Here they are in this server's time zone, ${serverTimeZone() ?? 'UTC'}; when the Mirth server is in another one, start this server with TZ set to that zone, or every such time is off by the difference`];
}

export function exportDataWarnings(mirthChannel: Record<string, unknown>, channelName: string): string[] {
  const sections = sectionsOf(getNestedRecord(mirthChannel, 'exportData') ?? {}, CARRIED_EXPORT_DATA);
  return sections.length === 0 ? [] : [`Channel "${channelName}": what its export says of ${sections.join(', ')} is not imported`];
}
