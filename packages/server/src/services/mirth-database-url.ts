// The options after the `?` of a Mirth database URL (D-426, D-476), read as the drivers Mirth brings read them
// (PostgreSQL 42.6.0, MySQL Connector/J 8.3.0). A value can be a credential, so no text here quotes one.
// The URLs of SQL Server have another form (mirth-sqlserver-url.ts).

import { sqlServerUrl, type SqlServerUrl } from './mirth-sqlserver-url.js';
import { getBoolean, getString } from './mirth-xml.js';

/** The database of a JDBC URL as the connector names it: MariaDB speaks MySQL's protocol, and jTDS is a driver for two. */
export function urlVendor(url: string): string | null {
  const scheme = /^jdbc:(?:jtds:)?(\w+):/i.exec(url)?.[1]?.toLowerCase() ?? null;
  return scheme === 'mariadb' ? 'mysql' : scheme;
}

const usesScript = (propsNode: Record<string, unknown>): boolean => getBoolean(propsNode, 'useScript', false);

/** UNKNOWN: the URL's type is a `${...}`, so it is read as each driver would. */
type Vendor = 'postgresql' | 'mysql' | 'mariadb' | 'UNKNOWN';

const RUNS_HERE = /^jdbc:(postgresql|mysql|mariadb)(?:\+srv)?:/i;
const NAMES_ITS_TYPE = /^jdbc:\w+:/i;
/** PostgreSQL's driver takes a URL without `//` for a database here. */
const THIS_MACHINE = /^jdbc:(?:postgresql:(?!\/\/|\$)|\w+:\/\/(?:localhost|127\.[\d.]+|\[::1\])?(?::(?:\d+|\$\{[^}]+\}))?(?:[/?]|$))/i;
const REFERENCE = /^\$\{[\w.-]+\}$/;

/** Both drivers skip a name in another case. MariaDB's own takes any. */
const READ_HERE: Readonly<Record<Exclude<Vendor, 'UNKNOWN'>, readonly string[]>> = {
  postgresql: ['ssl', 'sslmode', 'currentSchema', 'user', 'password'],
  // Mirth hands MySQL's driver the login of the connector, an empty one too, and that one wins.
  mysql: ['sslMode', 'useSSL', 'requireSSL', 'verifyServerCertificate', 'allowPublicKeyRetrieval', 'serverRSAPublicKeyFile', 'user', 'password'],
  mariadb: ['sslmode', 'usessl', 'allowpublickeyretrieval', 'serverrsapublickeyfile', 'user', 'password'],
};

/** Options that win over what stands before the `?`. */
const ELSEWHERE: Readonly<Record<Vendor, RegExp>> = {
  postgresql: /^(?:dbname|host|port|PGDBNAME|PGHOST|PGPORT)$/,
  mysql: /^dbname$/i,
  mariadb: /^$/,
  UNKNOWN: /^(?:dbname|host|port|PGDBNAME|PGHOST|PGPORT)$/i,
};

interface UrlOptions {
  readonly url: string;
  readonly vendor: Vendor;
  /** The last one of a name counts. Null is an option without a `=`. */
  readonly values: ReadonlyMap<string, string | null>;
}

/** Null when no option matters: the database does not run here, or a script connects by itself. */
function urlOptions(propsNode: Record<string, unknown>): UrlOptions | null {
  const url = getString(propsNode, 'url') ?? '';
  const start = url.indexOf('?');
  const known = RUNS_HERE.exec(url)?.[1]?.toLowerCase() as Vendor | undefined;
  if (usesScript(propsNode)) return null;
  if (known === undefined && (NAMES_ITS_TYPE.test(url) || !/[?]|\$\{/.test(url))) return null;
  const vendor = known ?? 'UNKNOWN';
  const values = new Map<string, string | null>();
  for (const option of start === -1 ? [] : url.slice(start + 1).split('&').filter((text) => text !== '')) {
    const equals = option.indexOf('=');
    const name = equals === -1 ? option : option.slice(0, equals);
    values.set(vendor === 'mariadb' ? name.toLowerCase() : name, equals === -1 ? null : decoded(option.slice(equals + 1)));
  }
  return { url, vendor, values };
}

function decoded(value: string): string {
  return new URLSearchParams(`v=${value}`).get('v') ?? '';
}

/** NONE: never. OFFERED: when the server offers it. ASKED: always. */
type Tls = 'NONE' | 'OFFERED' | 'ASKED';

const MODES: ReadonlyMap<string, Tls> = new Map([['disable', 'NONE'], ['disabled', 'NONE'], ['allow', 'OFFERED'], ['prefer', 'OFFERED'], ['preferred', 'OFFERED']]);

function modeOf(value: string | null | undefined): Tls | null {
  const mode = value?.trim().toLowerCase() ?? '';
  return mode === '' ? null : MODES.get(mode) ?? 'ASKED';
}

/** A `${...}` can turn it on, so it counts as on. */
function isOn(value: string | null | undefined): boolean {
  return value !== undefined && !['false', 'no'].includes(value?.trim().toLowerCase() ?? '');
}

function postgresTls(values: UrlOptions['values']): Tls {
  const ssl = values.get('ssl');
  const on = ssl !== undefined && (ssl === null || ['', 'true'].includes(ssl.trim().toLowerCase()) || ssl.includes('${'));
  return modeOf(values.get('sslmode')) ?? (on ? 'ASKED' : 'OFFERED');
}

function mysqlTls(values: UrlOptions['values']): Tls {
  const useSsl = values.get('useSSL');
  if (useSsl !== undefined && !isOn(useSsl)) return modeOf(values.get('sslMode')) ?? 'NONE';
  const on = [useSsl, values.get('requireSSL'), values.get('verifyServerCertificate')].some(isOn);
  return modeOf(values.get('sslMode')) ?? (on ? 'ASKED' : 'OFFERED');
}

/** MariaDB's own driver encrypts only when told to. */
function mariadbTls(values: UrlOptions['values']): Tls {
  return modeOf(values.get('sslmode')) ?? (isOn(values.get('usessl')) ? 'ASKED' : 'NONE');
}

function tlsOf({ vendor, values }: UrlOptions): Tls {
  switch (vendor) {
    case 'postgresql': return postgresTls(values);
    case 'mysql': return mysqlTls(values);
    case 'mariadb': return mariadbTls(values);
    default: return (['ASKED', 'NONE'] as const).find((tls) => [postgresTls(values), mysqlTls(values)].includes(tls)) ?? 'OFFERED';
  }
}

/** An option of PostgreSQL's driver can name another host than the one before the `?`. */
function onThisMachine({ url, vendor, values }: UrlOptions): boolean {
  const elsewhere = (vendor === 'postgresql' || vendor === 'UNKNOWN') && (values.has('host') || values.has('PGHOST'));
  return THIS_MACHINE.test(url) && !elsewhere;
}

/** Why the connector is imported with TLS on. With what is only offered, the data went out encrypted from Mirth, or could have. */
function tlsOn(options: UrlOptions): 'ASKED' | 'OFFERED' | null {
  const tls = tlsOf(options);
  if (tls === 'NONE' || (tls === 'OFFERED' && onThisMachine(options))) return null;
  return tls;
}

/** Null for another database, and for a script, which connects by itself. */
function sqlServerOf(propsNode: Record<string, unknown>): SqlServerUrl | null {
  return usesScript(propsNode) ? null : sqlServerUrl(getString(propsNode, 'url') ?? '');
}

export function databaseUrlProperties(propsNode: Record<string, unknown>): Record<string, unknown> {
  if (sqlServerOf(propsNode)?.tls === true) return { tls: true };
  const options = urlOptions(propsNode);
  return options !== null && tlsOn(options) !== null ? { tls: true } : {};
}

function setsSchema(vendor: Vendor, name: string, value: string | null): boolean {
  return (vendor === 'postgresql' || vendor === 'UNKNOWN') && (name === 'currentSchema' || (name === 'options' && /search[-_]path/i.test(value ?? '')));
}

/** With either, a table of the same name elsewhere would be read or written without an error. */
export function databaseUrlHolds(propsNode: Record<string, unknown>, connector: string): string[] {
  const options = urlOptions(propsNode);
  if (options === null) return [];
  const entries = [...options.values];
  const elsewhere = entries.map(([name]) => name).filter((name) => ELSEWHERE[options.vendor].test(name));
  return [
    ...(entries.some(([name, value]) => setsSchema(options.vendor, name, value))
      ? [`the URL of its ${connector} says which schema holds the tables of its SQL, and GalvaniGraph would use the user's default one`] : []),
    ...(elsewhere.length > 0
      ? [`the URL of its ${connector} names another server or database in its options (${elsewhere.join(', ')}), and GalvaniGraph would use what stands before them`] : []),
  ];
}

const tlsAsked = (prefix: string): string => `${prefix} asks for TLS in its URL and is imported with TLS on, which refuses a server certificate that Node does not trust or that is for another host name. For one of a private CA, set NODE_EXTRA_CA_CERTS for the GalvaniGraph server`;

function tlsWarnings(options: UrlOptions, prefix: string): string[] {
  const { vendor, values } = options;
  const tls = tlsOn(options);
  if (tls === 'OFFERED') {
    return [`${prefix} ${vendor === 'UNKNOWN' ? 'may use' : 'uses'} TLS in Mirth when the database server offers it, and is imported with TLS on, so it cannot connect when the database server has no TLS, or has a certificate that Node does not trust or that is for another host name. Without TLS, set it up on the database server, or turn TLS off for the connector to send in the clear. For a certificate of a private CA, set NODE_EXTRA_CA_CERTS for the GalvaniGraph server. For one of another name, set Host to a name it has, or give the database server a certificate for its host name`];
  }
  if (tls === 'ASKED') {
    return [tlsAsked(prefix)];
  }
  const value = (name: string): string | null | undefined => values.get(vendor === 'mariadb' ? name.toLowerCase() : name);
  const publicKey = vendor !== 'postgresql' && (isOn(value('allowPublicKeyRetrieval')) || value('serverRSAPublicKeyFile') !== undefined);
  return publicKey ? [`${prefix} gets the server's public key for its login by an option of its URL; here a login can need the key in Server public key, or TLS on`] : [];
}

/** An option without a `=` can be the rest of a password with an `&`, so only a reference is named. */
function nameOf(name: string, value: string | null): string {
  return (value !== null && /^[\w.-]+$/.test(name)) || REFERENCE.test(name) ? name : 'one it cannot read';
}

function otherOptions({ vendor, values }: UrlOptions): string[] {
  const read = new Set(vendor === 'UNKNOWN' ? Object.values(READ_HERE).flat() : READ_HERE[vendor]);
  const others = [...values].filter(([name, value]) => !read.has(name) && !setsSchema(vendor, name, value) && !ELSEWHERE[vendor].test(name));
  return [...new Set(others.map(([name, value]) => nameOf(name, value)))];
}

/** Of what every driver has: a login in the URL, and options that nothing here reads. */
function optionWarnings(prefix: string, login: readonly string[], others: readonly string[]): string[] {
  return [
    ...(login.length === 0 ? [] : [`${prefix} has the ${login.join(' and ')} of its login in its URL, which the import does not read: set them on the connector`]),
    ...(others.length === 0 ? [] : [`${prefix} has options in its URL that GalvaniGraph does not have (${others.join(', ')}): check what they change`]),
  ];
}

function sqlServerTlsWarnings({ host, tls, anyCertificate, loginEncrypted }: SqlServerUrl, prefix: string): string[] {
  if (tls) {
    return [`${tlsAsked(prefix)}${anyCertificate ? '. In Mirth it takes any certificate, also the one that SQL Server makes for itself, which is refused here: give the server a certificate first' : ''}`];
  }
  const here = /^(?:localhost|127\.[\d.]+|\.|\(local\))?(?:\\|$)/i.test(host);
  return here || !loginEncrypted ? []
    : [`${prefix} sends its password encrypted in Mirth, although nothing after it. Here everyone on the network can read it until you turn TLS on for the connector, which needs a certificate on the server that Node trusts`];
}

function sqlServerWarnings(url: SqlServerUrl, username: string, prefix: string): string[] {
  const windows = url.windowsLogin || username.includes('\\') || (url.jtds && username === '' && !url.login.includes('user'));
  return [
    ...sqlServerTlsWarnings(url, prefix),
    ...(windows ? [`${prefix} signs in to SQL Server as a Windows user, which GalvaniGraph cannot do, so it will not connect: give it a SQL Server login`] : []),
    ...(url.host === '' || url.database === '' ? [`${prefix} has no ${url.host === '' ? 'host' : 'database'} in its URL${url.host === '' ? '' : ', and in Mirth uses the default database of its login'}: fill it in, or the channel does not deploy`] : []),
    ...(url.portLeftOut ? [`${prefix} names an instance and a port, and is imported with the instance, which its driver in Mirth asks for first. If a firewall blocks that question (UDP port 1434), take the instance out of Host and set Port`] : []),
    ...optionWarnings(prefix, url.login, url.others),
  ];
}

export function databaseUrlWarnings(propsNode: Record<string, unknown>, connector: string, channelName: string): string[] {
  const prefix = `Channel "${channelName}": the ${connector}`;
  const sqlServer = sqlServerOf(propsNode);
  if (sqlServer !== null) return sqlServerWarnings(sqlServer, getString(propsNode, 'username') ?? '', prefix);
  const options = urlOptions(propsNode);
  if (options === null) return [];
  return [
    ...tlsWarnings(options, prefix),
    ...databaseUrlHolds(propsNode, connector).map((hold) => `Channel "${channelName}": ${hold}`),
    ...optionWarnings(prefix, options.vendor === 'mysql' ? [] : ['user', 'password'].filter((name) => options.values.has(name)), otherOptions(options)),
  ];
}
