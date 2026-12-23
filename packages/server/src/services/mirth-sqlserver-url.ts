// A Mirth URL of SQL Server, read as the two drivers Mirth brings for it read theirs (mssql-jdbc 8.4.1 and jTDS 1.3.1), and
// their call of a procedure (D-592). A value can be a credential, so no text here quotes one.

const NUMBER = String.raw`\d+|\$\{[^}]+\}`;
const URL_PARTS = new RegExp(String.raw`^jdbc:(jtds:)?sqlserver:\/\/([^:;/\\]*)(?:\\([^:;/]*))?(?::(${NUMBER}))?(?:\/([^;]*))?(?:;(.*))?$`, 'is');

/** Microsoft's other names for an option. jTDS has none. */
const SAME_AS: Readonly<Record<string, string>> = { database: 'databasename', server: 'servername', port: 'portnumber', username: 'user' };

const LOCATION: ReadonlySet<string> = new Set(['servername', 'portnumber', 'instancename', 'instance', 'databasename']);
const TLS: ReadonlySet<string> = new Set(['encrypt', 'trustservercertificate', 'hostnameincertificate', 'ssl']);
const LOGIN: ReadonlySet<string> = new Set(['user', 'password']);
const WINDOWS: ReadonlySet<string> = new Set(['integratedsecurity', 'authenticationscheme', 'domain', 'usentlmv2', 'usekerberos']);

export interface SqlServerUrl {
  readonly jtds: boolean;
  /** With the instance that Mirth asks for the port of. */
  readonly host: string;
  readonly port: string;
  readonly database: string;
  /** jTDS asks the instance first, and takes the port only when it has no answer. */
  readonly portLeftOut: boolean;
  readonly tls: boolean;
  /** Mirth does not look at the certificate. */
  readonly anyCertificate: boolean;
  readonly windowsLogin: boolean;
  /** Those of the login that win over the connector's. */
  readonly login: readonly string[];
  /** The names of the options that nothing here reads. */
  readonly others: readonly string[];
}

interface Option {
  readonly name: string;
  /** Null without a `=`. */
  readonly value: string | null;
}

function endOf(text: string, sign: string, from: number): number {
  const at = text.indexOf(sign, from);
  return at === -1 ? text.length : at;
}

/** Microsoft's driver takes a value in braces, with a `;` in it. */
function optionsOf(text: string, jtds: boolean): readonly Option[] {
  const options: Option[] = [];
  const lastBrace = jtds ? -1 : text.lastIndexOf('}');
  for (let at = 0, end = 0; at < text.length; at = end + 1) {
    end = endOf(text, ';', at);
    const option = text.slice(at, end);
    const equals = option.indexOf('=');
    const name = (equals === -1 ? option : option.slice(0, equals)).trim();
    let value = equals === -1 ? null : option.slice(equals + 1).trim();
    const brace = at + equals + 1;
    if (value?.startsWith('{') === true && brace < lastBrace) {
      const close = endOf(text, '}', brace);
      value = text.slice(text.indexOf('{', brace) + 1, close);
      end = endOf(text, ';', close);
    }
    if (name !== '' || value !== null) options.push({ name, value });
  }
  return options;
}

/** A `${...}` can turn it on, so it counts as on. */
const isOn = (value: string | undefined): boolean => value !== undefined && !['', 'false'].includes(value.toLowerCase());

function jtdsTls(ssl: string): Pick<SqlServerUrl, 'tls' | 'anyCertificate'> {
  const mode = ssl.toLowerCase();
  // With `request` the session is encrypted only where the server wants that, and then the connector says to turn TLS on.
  return { tls: ['require', 'authenticate'].includes(mode) || mode.includes('${'), anyCertificate: mode === 'require' };
}

function microsoftTls(values: ReadonlyMap<string, string>): Pick<SqlServerUrl, 'tls' | 'anyCertificate'> {
  const tls = isOn(values.get('encrypt'));
  return { tls, anyCertificate: tls && isOn(values.get('trustservercertificate')) };
}

function usesWindows(values: ReadonlyMap<string, string>, jtds: boolean): boolean {
  if (jtds) return (values.get('domain') ?? '') !== '';
  const scheme = values.get('authenticationscheme')?.toLowerCase() ?? '';
  return isOn(values.get('integratedsecurity')) || !['', 'nativeauthentication'].includes(scheme);
}

/** An option without a `=` can be the rest of a password with a `;`, so only a reference is named. */
function nameOf({ name, value }: Option): string {
  return (value !== null && /^[\w.-]+$/.test(name)) || /^\$\{[\w.-]+\}$/.test(name) ? name : 'one it cannot read';
}

/** Null for a URL of another database, or one that no driver of Mirth's can read. */
export function sqlServerUrl(url: string): SqlServerUrl | null {
  const parts = URL_PARTS.exec(url);
  if (parts === null) return null;
  const [, driver, server = '', named = '', port = '', path = '', text = ''] = parts;
  const jtds = driver !== undefined;
  const canonical = (name: string): string => (jtds ? name.toLowerCase() : SAME_AS[name.toLowerCase()] ?? name.toLowerCase());
  const options = optionsOf(text, jtds);
  const values = new Map(options.map(({ name, value }) => [canonical(name), value ?? '']));
  const instance = values.get(jtds ? 'instance' : 'instancename') || named;
  const number = values.get('portnumber') || port;
  const byInstance = instance !== '' && (jtds || number === '');
  const known = new Set([...LOCATION, ...TLS, ...LOGIN, ...WINDOWS]);
  return {
    jtds,
    host: `${values.get('servername') || server}${byInstance ? `\\${instance}` : ''}`,
    port: byInstance ? '' : number,
    database: values.get('databasename') || path,
    portLeftOut: byInstance && number !== '',
    ...(jtds ? jtdsTls(values.get('ssl') ?? '') : microsoftTls(values)),
    windowsLogin: usesWindows(values, jtds),
    login: jtds ? [...LOGIN].filter((name) => values.has(name)) : [],
    others: [...new Set(options.filter(({ name }) => !known.has(canonical(name))).map(nameOf))],
  };
}

const NAME = String.raw`(?:[\w$#@]+|\[[^\]]+\])`;
const ARGUMENT = String.raw`(?:@[\w$#@]+\s*=\s*)?(?:\$\{[^}]+\}|[+-]?\d+(?:\.\d+)?|null|N?'(?:[^'$]|'')*')`;
const ARGUMENTS = String.raw`${ARGUMENT}(?:\s*,\s*${ARGUMENT})*`;
const CALL = new RegExp(String.raw`^\s*\{\s*call\s+(${NAME}(?:\.${NAME}?)*)(?:\s*\(\s*(${ARGUMENTS})?\s*\)|\s+(${ARGUMENTS}))?\s*\}\s*;?\s*$`, 'i');

/** `{call store(${mrn})}`, which Mirth's drivers turn into this, and SQL Server does not know. */
export function withoutCall(sql: string): string {
  const call = CALL.exec(sql);
  if (call === null) return sql;
  const [, name = '', bracketed, bare] = call;
  return `EXEC ${name} ${bracketed ?? bare ?? ''}`.trimEnd();
}

const QUOTED_OR_COMMENT = /'(?:[^']|'')*'|"[^"]*"|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g;

/** Whether the SQL has another form that a JDBC driver translates, such as `{fn now()}` or `{ts '...'}`. */
export function hasJdbcEscape(sql: string): boolean {
  return /(?:^|[^$])\{\s*(?:\?|(?:call|fn|ts|d|t|oj|escape)\b)/i.test(sql.replace(QUOTED_OR_COMMENT, "''"));
}
