// D-592: a Mirth URL of SQL Server, as the drivers Mirth brings read it. What each driver does was seen on the drivers
// themselves (mssql-jdbc 8.4.1 and jTDS 1.3.1) against a SQL Server 2022.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import type { MirthConvertResult } from '../mirth-import.service.js';
import { validateConnectorProperties } from '../connector-validation.service.js';
import { hasCall, sqlServerUrl, withoutCall } from '../mirth-sqlserver-url.js';
import { CHANNEL_READER, NO_QUEUE, convertChannel, destinationSettings, expectWarned, sourceSettings, transformer, xml } from '../../../test/mirth-channel.js';

const MS = 'jdbc:sqlserver://db.example:1433;databaseName=lab';
const JTDS = 'jdbc:jtds:sqlserver://db.example:1433/lab';

function writer(url: string, settings: Readonly<Record<string, string>> = {}): MirthConvertResult {
  return convertChannel(CHANNEL_READER, {
    transport: 'Database Writer', className: 'jdbc.DatabaseDispatcherProperties',
    properties: NO_QUEUE + xml({ driver: 'x', url, username: 'u', password: 'p', query: 'INSERT INTO t VALUES (1)', useScript: 'false', ...settings }),
  });
}

function reader(url: string, settings: Readonly<Record<string, string>> = {}): MirthConvertResult {
  return convertChannel({
    transport: 'Database Reader', className: 'jdbc.DatabaseReceiverProperties', transformer: transformer('JSON'),
    properties: xml({ driver: 'x', url, username: 'u', password: 'p', select: 'SELECT id FROM t', update: '', useScript: 'false', updateMode: '1', ...settings }),
  });
}

describe('where a SQL Server URL of Mirth leads', () => {
  it.each<[string, { host: string; port?: string; database?: string }]>([
    [MS, { host: 'db.example', port: '1433', database: 'lab' }],
    ['jdbc:sqlserver://h;database=lab', { host: 'h', database: 'lab' }],
    ['jdbc:sqlserver://h:1500;DATABASENAME= lab ;selectMethod=cursor;', { host: 'h', port: '1500', database: 'lab' }],
    ['jdbc:sqlserver://h:1500;databaseName={la;b}', { host: 'h', port: '1500', database: 'la;b' }],
    ['jdbc:sqlserver://h:1500;databaseName={a}}b}', { host: 'h', port: '1500', database: 'a}b' }],
    ['jdbc:sqlserver://;serverName=h\\LAB;databaseName=lab', { host: 'h\\LAB', database: 'lab' }],
    ['jdbc:sqlserver://h:1500 ;databaseName=lab', { host: 'h', port: '1500', database: 'lab' }],
    ['jdbc:sqlserver://h:1500;databaseName=a;databaseName=b', { host: 'h', port: '1500', database: 'b' }],
    ['jdbc:sqlserver://h\\LAB;databaseName=lab', { host: 'h\\LAB', database: 'lab' }],
    // Microsoft's driver does not ask for the instance when it has a port, and the connector would ask.
    ['jdbc:sqlserver://h\\LAB:1500;databaseName=lab', { host: 'h', port: '1500', database: 'lab' }],
    ['jdbc:sqlserver://;serverName=h;instanceName=LAB;databaseName=lab', { host: 'h\\LAB', database: 'lab' }],
    ['jdbc:sqlserver://h:1;server=g;port=9;instanceName=LAB', { host: 'g', port: '9' }],
    ['jdbc:sqlserver://${DB_HOST}:${DB_PORT};databaseName=${DB_NAME}', { host: '${DB_HOST}', port: '${DB_PORT}', database: '${DB_NAME}' }],
    [JTDS, { host: 'db.example', port: '1433', database: 'lab' }],
    ['JDBC:JTDS:SQLSERVER://h/lab', { host: 'h', database: 'lab' }],
    ['jdbc:jtds:sqlserver://h/lab;databaseName=other', { host: 'h', database: 'other' }],
    ['jdbc:jtds:sqlserver://h/lab;instance=LAB', { host: 'h\\LAB', database: 'lab' }],
    ['jdbc:jtds:sqlserver://h/lab;portNumber=9;serverName=g', { host: 'g', port: '9', database: 'lab' }],
    ['jdbc:jtds:sqlserver://h:1500/lab;INSTANCE=LAB', { host: 'h\\LAB', database: 'lab' }],
  ])('reads %s', (url, { host, port = '', database = '' }) => {
    expect(sqlServerUrl(url)).toMatchObject({ host, port, database });
  });

  it.each(['jdbc:jtds:sybase://h/lab', 'jdbc:postgresql://h/lab', 'jdbc:sqlserver:h', 'jdbc:sqlserver://h:port;databaseName=lab', '${DB_URL}'])('leaves %s to others', (url) => {
    expect(sqlServerUrl(url)).toBeNull();
  });

  it('takes time that follows the length of the URL or the SQL', () => {
    const started = performance.now();
    for (const part of [';', '=', ';a={', ';a={}}', '{', '}', '\\', '${', ';=', ' ']) sqlServerUrl(`${MS}${part.repeat(50_000)}`);
    for (const [start, part] of [['', '['], ['{call x(', ' '], ['{call x}', ' '], ['{call x(1', ' '], ['{call x(', '1,'], ['{', '{ '], ['', '/*']] as const) hasCall(withoutCall(`${start}${part.repeat(100_000)}y`));
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('is imported so that it deploys, for either driver', () => {
    for (const url of [MS, JTDS]) {
      const settings = destinationSettings(writer(url));
      expect(settings).toMatchObject({ vendor: 'sqlserver', host: 'db.example', port: 1433, database: 'lab', username: 'u', password: 'p' });
      expect(validateConnectorProperties('DATABASE', 'destination', settings)).toMatchObject({ ok: true });
      expect(sourceSettings(reader(url))).toMatchObject({ vendor: 'sqlserver', host: 'db.example', port: 1433, database: 'lab' });
    }
  });

  it('is named when a part is missing or cannot be read', () => {
    expectWarned(writer('jdbc:sqlserver://h:1500'), 'no database in its URL, and in Mirth uses the default database of its login: fill it in');
    expectWarned(writer('jdbc:sqlserver://;databaseName=lab'), 'no host in its URL: fill it in');
    expectWarned(writer('jdbc:sqlserver://h:port;databaseName=lab'), 'URL is none that a SQL Server driver of Mirth reads; fill in the database type, host, port and database by hand');
    expectWarned(writer('jdbc:jtds:sqlserver://h:1500/lab;instance=LAB'), 'names an instance and a port, and is imported with the instance');
    expectWarned(writer('jdbc:jtds:sybase://h/lab'), 'uses sybase, which GalvaniGraph cannot connect to');
  });
});

describe('TLS and the login in a SQL Server URL of Mirth', () => {
  it.each([
    [`${MS};encrypt=true`, false], [`${MS};ENCRYPT = True `, false], [`${MS};encrypt=\${DB_TLS}`, false], [`${MS};encrypt=true;trustServerCertificate=true`, true],
    [`${JTDS};ssl=require`, true], [`${JTDS};SSL=AUTHENTICATE`, false], [`${JTDS};ssl=\${DB_TLS}`, false],
  ])('turns TLS on for %s, and says so', (url, anyCertificate) => {
    const written = writer(url);
    expect(destinationSettings(written)).toMatchObject({ tls: true });
    expect(sourceSettings(reader(url))).toMatchObject({ tls: true });
    expect(written.warnings).toEqual([expect.stringContaining('asks for TLS in its URL and is imported with TLS on')]);
    expect(written.warnings[0]?.includes('In Mirth it takes any certificate')).toBe(anyCertificate);
  });

  it.each([MS, `${MS};encrypt=false`, `${MS};trustServerCertificate=true`, `${JTDS};ssl=request`])('stays off for %s, and the preview says that the password is no longer encrypted', (url) => {
    expect(destinationSettings(writer(url))).not.toHaveProperty('tls');
    expect(writer(url).warnings).toEqual([expect.stringContaining('sends its password encrypted in Mirth, although nothing after it')]);
  });

  it.each([JTDS, `${JTDS};ssl=off`, 'jdbc:sqlserver://localhost:1433;databaseName=lab', 'jdbc:sqlserver://localhost\\LAB;databaseName=lab'])('stays off for %s, with nothing to say', (url) => {
    expect(destinationSettings(writer(url))).not.toHaveProperty('tls');
    expect(writer(url).warnings).toEqual([]);
  });

  it.each([`${MS};encrypt=true;integratedSecurity=true`, `${MS};encrypt=true;authenticationScheme=JavaKerberos`, `${JTDS};domain=HOSPITAL`, `${JTDS};useKerberos=true`, `${JTDS};user=`])('of a Windows user is named: %s', (url) => {
    expectWarned(writer(url), 'signs in to SQL Server as a Windows user');
  });

  it('of a Windows user is named by its name too, and with jTDS by having none', () => {
    expect(writer(JTDS, { username: 'HOSPITAL\\mirth' }).warnings).toEqual([expect.stringContaining('signs in to SQL Server as a Windows user')]);
    expect(writer(JTDS, { username: '' }).warnings).toEqual([expect.stringContaining('signs in to SQL Server as a Windows user')]);
    expect(writer(`${JTDS};domain=;useKerberos=false`).warnings).toEqual([]);
    expect(writer('jdbc:sqlserver://localhost;databaseName=lab', { username: '' }).warnings).toEqual([]);
  });

  it('counts only with jTDS: the connector\'s login wins with Microsoft\'s driver', () => {
    expect(writer(`${JTDS};user=other;password=hunter2`).warnings).toEqual([expect.stringContaining('has the user and password of its login in its URL')]);
    const microsoft = writer('jdbc:sqlserver://localhost;databaseName=lab;userName=other;password={hunter2}};secret=x}').warnings;
    expect(microsoft).toEqual([]);
  });

  it('are not read for a script, which connects by itself', () => {
    const script = writer(`${MS};encrypt=true`, { useScript: 'true', query: 'var x = {d: 1};' });
    expect(destinationSettings(script)).not.toHaveProperty('tls');
    expect(script.warnings).toEqual([expect.stringContaining('JavaScript mode')]);
  });
});

describe('the other options of a SQL Server URL of Mirth', () => {
  it('are named, without a value or what may be the rest of a password', () => {
    const [warning, ...more] = writer(`${JTDS};useCursors=true;appName=secret1;pass word;\${DB_OPTIONS};useCursors=false`).warnings;
    expect(warning).toContain('has options in its URL that GalvaniGraph does not have (useCursors, appName, one it cannot read, ${DB_OPTIONS})');
    expect(warning).not.toContain('secret1');
    expect(warning).not.toContain('pass word');
    expect(more).toEqual([]);
  });
});

describe('a call of a procedure in the SQL of Mirth', () => {
  it.each([
    ['{call store(${mrn}, ${value})}', 'EXEC store ${mrn}, ${value}'],
    ["{ CALL [his].dbo.[store it] ( 'it''s', N'x', -1.5, NULL, @a = ${mrn} ) } ;", "EXEC [his].dbo.[store it] 'it''s', N'x', -1.5, NULL, @a = ${mrn}"],
    ['{call due_orders}', 'EXEC due_orders'],
    ['{call his..due_orders()}', 'EXEC his..due_orders'],
    ['{call store ${mrn}, 1}', 'EXEC store ${mrn}, 1'],
  ])('%s becomes %s', (call, exec) => {
    expect(withoutCall(call)).toBe(exec);
    expect(hasCall(exec)).toBe(false);
  });

  it.each(['{call store(getdate())}', '{? = call store(${mrn})}', "{call store('${mrn}')}", '{call store(${mrn}); DELETE FROM t}', '{call store(${mrn}'])('%s is left, for the preview to name', (sql) => {
    expect(withoutCall(sql)).toBe(sql);
    expect(hasCall(sql)).toBe(true);
  });

  it.each(['SELECT ${d}, ${ts} FROM t', "INSERT t VALUES ('{call x}')", 'SELECT 1 /* a /* b */ {call x} */', 'SELECT [{call a}] FROM t', 'EXEC store ${call}', "SELECT {fn now()} WHERE d > {ts '2026-01-02 03:04:05'}"])('%s has none', (sql) => {
    expect(hasCall(sql)).toBe(false);
  });

  it('is written so in each statement of a SQL Server connector, and in none of another database', () => {
    const local = 'jdbc:sqlserver://localhost;databaseName=lab';
    expect(destinationSettings(writer(local, { query: '{call store(${mrn})}' }))).toMatchObject({ query: 'EXEC store ${mrn}' });
    expect(sourceSettings(reader(local, { select: '{call due}', update: '{call mark(${id})}', updateMode: '3' }))).toMatchObject({ selectQuery: 'EXEC due', updateQuery: 'EXEC mark ${id}' });
    expect(writer(local, { query: '{call store(${mrn})}' }).warnings).toEqual([]);
    expect(writer(local, { query: '{call store(getdate())}' }).warnings).toEqual([expect.stringContaining('calls a procedure as {call ...}')]);
    expect(destinationSettings(writer('jdbc:mysql://localhost/lab', { query: '{call store(${mrn})}' }))).toMatchObject({ query: '{call store(${mrn})}' });
  });
});

describe('what a Mirth Database Reader on SQL Server marks', () => {
  const warnings = (settings: Readonly<Record<string, string>>): string => reader('jdbc:jtds:sqlserver://localhost/lab', { update: 'UPDATE t SET sent = 1 WHERE sent = 0', updateMode: '2', ...settings }).warnings.join('\n');

  it('is read as Transact-SQL', () => {
    expect(warnings({ select: 'SELECT [id] FROM t', update: 'UPDATE t SET sent = 1 WHERE id = ${id}', updateMode: '3' })).not.toContain('in its update statement');
    expect(warnings({ select: 'SELECT TOP 10 [id] FROM t', update: 'UPDATE t SET sent = 1 WHERE mrn = ${mrn}', updateMode: '3' })).toContain('${mrn} in its update statement, which its query does not return');
  });

  it('in one statement can include rows that came during the poll, unless the database allows snapshots', () => {
    const once = warnings({});
    expect(once).toContain('falls due while the poll runs, unless the database allows snapshots (ALTER DATABASE ... SET ALLOW_SNAPSHOT_ISOLATION ON)');
    expect(once).toContain('changes while the poll runs, where the database allows snapshots');
    expect(once).not.toContain('into memory');
    expect(once).not.toContain('READPAST');
    expect(warnings({ select: 'SELECT id FROM t WITH (READPAST)' })).toContain('take READPAST out of the query');
  });
});
