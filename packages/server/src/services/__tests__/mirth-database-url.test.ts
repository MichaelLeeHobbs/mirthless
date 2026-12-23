// D-426, D-476: what a Mirth database URL asks for after its `?` is carried, named or holds the channel.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import type { MirthConvertResult } from '../mirth-import.service.js';
import { validateConnectorProperties } from '../connector-validation.service.js';
import { CHANNEL_READER, NO_QUEUE, convertChannel, destinationSettings, expectHeld, expectWarned, sourceSettings, transformer, xml } from '../../../test/mirth-channel.js';

const PG = 'jdbc:postgresql://db.example:5432/app';
const MYSQL = 'jdbc:mysql://db.example:3306/app';
const MARIADB = 'jdbc:mariadb://db.example:3306/app';
const TLS_ASKED = 'asks for TLS in its URL and is imported with TLS on';
const TLS_OFFERED = 'TLS in Mirth when the database server offers it, and is imported with TLS on';

const escaped = (url: string): string => url.replaceAll('&', '&amp;');

function writer(url: string, enabled = true, useScript = 'false'): MirthConvertResult {
  return convertChannel(CHANNEL_READER, {
    transport: 'Database Writer', className: 'jdbc.DatabaseDispatcherProperties', enabled,
    properties: NO_QUEUE + xml({ driver: 'x', url: escaped(url), username: 'u', password: 'p', query: 'INSERT INTO t VALUES (1)', useScript }),
  });
}

function reader(url: string): MirthConvertResult {
  return convertChannel({
    transport: 'Database Reader', className: 'jdbc.DatabaseReceiverProperties', transformer: transformer('JSON'),
    properties: xml({ driver: 'x', url: escaped(url), username: 'u', password: 'p', select: 'SELECT id FROM t', update: '', useScript: 'false', updateMode: '1' }),
  });
}

describe('TLS in a Mirth database URL', () => {
  it.each([
    `${PG}?ssl=true`, `${PG}?ssl`, `${PG}?sslmode=require`, `${PG}?sslmode=verify-full&ssl=false`, `${PG}?sslmode=\${DB_TLS}`,
    `${MYSQL}?useSSL=true`, `${MYSQL}?requireSSL=true`, `${MYSQL}?verifyServerCertificate=true`, `${MYSQL}?serverTimezone=UTC&sslMode=REQUIRED`, `${MYSQL}?sslMode=VERIFY_IDENTITY&useSSL=false`,
    `${MARIADB}?sslMode=trust`, `${MARIADB}?useSsl=true`, `${PG}?ssl=true&sslMode=disable`, `${PG}?sslmode=disable&sslmode=require`,
  ])('turns TLS on for %s, and says so', (url) => {
    const written = writer(url);
    expect(destinationSettings(written)).toMatchObject({ host: 'db.example', database: 'app', tls: true });
    expect(validateConnectorProperties('DATABASE', 'destination', destinationSettings(written))).toMatchObject({ ok: true });
    expectWarned(written, TLS_ASKED);
    expect(sourceSettings(reader(url))).toMatchObject({ tls: true });
    expectWarned(reader(url), TLS_ASKED);
  });

  it.each([PG, `${PG}?ssl=false`, `${PG}?ssl=no`, `${PG}?ssl=0`, 'jdbc:postgresql://localhost:5432,db2.example:5432/app', `${PG}?sslmode=prefer`, `${PG}?sslmode=allow`, MYSQL, `${MYSQL}?sslMode=PREFERRED&useSSL=true`, `${MYSQL}?usessl=false`, `${MYSQL}?sslmode=DISABLED`, 'jdbc:postgresql://${DB_HOST}/app', 'jdbc:${DB_TYPE}://db.example/app', '${DB_URL}', '${DB_BASE}?connectTimeout=5'])('that the server may offer is on for %s, and the preview says what to do when it does not connect', (url) => {
    for (const [settings, result] of [[destinationSettings(writer(url)), writer(url)], [sourceSettings(reader(url)), reader(url)]] as const) {
      expect(settings).toMatchObject({ tls: true });
      expectWarned(result, TLS_OFFERED);
      expectWarned(result, 'cannot connect when the database server has no TLS, or has a certificate that Node does not trust or that is for another host name');
      expectWarned(result, 'turn TLS off for the connector to send in the clear');
      expectWarned(result, 'set NODE_EXTRA_CA_CERTS for the GalvaniGraph server');
      expectWarned(result, 'set Host to a name it has, or give the database server a certificate for its host name');
      expect(result.holds).toEqual({});
    }
  });

  it.each([
    `${PG}?sslmode=disable`, `${MYSQL}?useSSL=false`, `${MYSQL}?useSSL=no`, `${MYSQL}?useSSL=false&requireSSL=true`, `${MYSQL}?sslMode=DISABLED&useSSL=true`, MARIADB, `${MARIADB}?sslMode=disable`,
    'jdbc:postgresql://localhost:5432/app', 'jdbc:mysql://127.0.0.1/app', 'jdbc:postgresql://[::1]:5432/app',
  ])('that is not used, or not needed on the same machine, is not named for %s', (url) => {
    expect(writer(url).warnings).toEqual([]);
    expect(destinationSettings(writer(url))).not.toHaveProperty('tls');
  });

  it.each(['${DB_BASE}?sslmode=disable', '${DB_BASE}?sslMode=DISABLED', '${DB_BASE}?useSSL=false'])('stays off for %s, which turns it off for one of the drivers', (url) => {
    expect(destinationSettings(writer(url))).not.toHaveProperty('tls');
  });

  it.each(['jdbc:postgresql:app', 'jdbc:postgresql://localhost:${DB_PORT}/app', 'jdbc:mysql://127.0.0.1:${DB_PORT}/app'])('is not turned on for %s, which is this machine', (url) => {
    expect(destinationSettings(writer(url))).not.toHaveProperty('tls');
    expect(writer(url).warnings.join(' ')).not.toContain('TLS in Mirth');
  });

  it.each(['jdbc:postgresql://localhost/app?ssl=true', 'jdbc:mysql://localhost/app?useSSL=true'])('that the URL asks for is on for this machine too: %s', (url) => {
    expect(destinationSettings(writer(url))).toMatchObject({ tls: true });
    expectWarned(writer(url), TLS_ASKED);
  });

  it.each(['jdbc:postgresql://localhost/app?PGHOST=db.example', 'jdbc:postgresql:///app?host=db.example', 'jdbc:postgresql:${DB_REST}'])('is on for %s, which can be another machine', (url) => {
    expect(destinationSettings(writer(url))).toMatchObject({ tls: true });
    expect(writer(url).warnings).toContainEqual(expect.stringContaining(TLS_OFFERED));
  });

  it('is kept for a URL of several hosts, whose host is filled in by hand', () => {
    expect(destinationSettings(writer('jdbc:mysql://a.example,b.example/app?useSSL=true'))).toMatchObject({ vendor: 'mysql', tls: true });
  });

  it.each(['jdbc:${DB_TYPE}://db.example/app?ssl=true', '${DB_BASE}?useSSL=true'])('is read of %s, whose database type is a reference', (url) => {
    expect(destinationSettings(writer(url))).toMatchObject({ tls: true });
    expectWarned(writer(url), TLS_ASKED);
    expectWarned(writer(url), 'fill in the database type, host, port and database by hand before deploying, and check what the URL says of TLS');
  });

  it('is not read for a script, which connects by itself in Mirth', () => {
    const result = writer(`${PG}?ssl=true&currentSchema=lab`, true, 'true');
    expect(result.holds).toEqual({});
    expect(result.warnings).toEqual([expect.stringContaining('JavaScript mode')]);
  });

  it('is said of a disabled destination too', () => {
    expectWarned(writer(`${PG}?ssl=true`, false), TLS_ASKED);
  });
});

describe('another option of a Mirth database URL', () => {
  it.each([
    `${PG}?sslmode=disable&currentSchema=lab`, `${PG}?sslmode=disable&options=-c%20search_path%3Dlab`, `${PG}?sslmode=disable&options=-c+search-path%3Dlab`, '${DB_BASE}?currentSchema=lab',
  ])('that names the schema holds the channel: %s', (url) => {
    expectHeld(writer(url), 'the URL of its Database Writer "Out" says which schema holds the tables');
    expectHeld(reader(url), 'the URL of its Database Reader says which schema holds the tables');
    expect(writer(url).warnings.join(' ')).not.toContain('GalvaniGraph does not have (');
  });

  it.each([
    [`${PG}?sslmode=disable&dbname=other`, 'dbname'], [`${PG}?sslmode=disable&host=h2&PGPORT=99`, 'host, PGPORT'], [`${MYSQL}?useSSL=false&dbName=other`, 'dbName'],
  ])('that names another server or database holds the channel: %s', (url, names) => {
    expectHeld(writer(url), `names another server or database in its options (${names})`);
    expect(writer(url).warnings).toHaveLength(2);
  });

  it.each([
    [`${MARIADB}?ssl=true`, 'ssl'], [`${MYSQL}?useSSL=false&ssl=true&currentSchema=lab&host=h2`, 'ssl, currentSchema, host'], [`${PG}?sslmode=disable&useSSL=true&sslMode=require`, 'useSSL, sslMode'],
  ])('that the driver of its database does not know is named: %s', (url, names) => {
    const result = writer(url);
    expect(result.holds).toEqual({});
    expect(result.warnings).toEqual([expect.stringContaining(`GalvaniGraph does not have (${names})`)]);
  });

  it('is named without its value', () => {
    const result = writer(`${MYSQL}?useSSL=false&serverTimezone=Europe/Vienna&sessionVariables=x1&serverTimezone=UTC&top:secret=1&\${MORE}`);
    expectWarned(result, 'options in its URL that GalvaniGraph does not have (serverTimezone, sessionVariables, one it cannot read, ${MORE})');
    expect(result.warnings.join(' ')).not.toMatch(/Vienna|UTC|x1|secret/);
  });

  it('of the rest of a password with an & in it is not quoted', () => {
    const result = writer(`${MYSQL}?useSSL=false&password=Tr0ub&dor3`);
    expectWarned(result, 'does not have (one it cannot read)');
    expect(JSON.stringify(result)).not.toMatch(/Tr0ub|dor3/);
    expect(JSON.stringify(writer('${DB_BASE}?password=s3cret'))).not.toContain('s3cret');
  });

  it('is read in time that follows the length of the URL', () => {
    const url = `${PG}?${'options=a&'.repeat(40_000)}options=${'s'.repeat(400_000)}`;
    const start = performance.now();
    expectWarned(writer(url), 'does not have (options)');
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it('that carries the login is named, and its value is not', () => {
    const result = writer(`${PG}?sslmode=disable&user=lab&password=s3cret`);
    expectWarned(result, 'has the user and password of its login in its URL');
    expect(JSON.stringify(result)).not.toContain('s3cret');
    // Mirth hands MySQL's driver the connector's login, which wins.
    expect(writer(`${MYSQL}?useSSL=false&user=lab&password=x`).warnings).toEqual([]);
  });

  it('that gets the public key of a MySQL server is named, unless TLS is on', () => {
    expectWarned(writer(`${MYSQL}?useSSL=false&allowPublicKeyRetrieval=true`), 'Server public key');
    expectWarned(writer(`${MYSQL}?useSSL=false&serverRSAPublicKeyFile=/k.pem`), 'Server public key');
    for (const off of ['false', 'no']) expect(writer(`${MYSQL}?useSSL=false&allowPublicKeyRetrieval=${off}`).warnings).toEqual([]);
    expect(writer(`${MYSQL}?useSSL=true&allowPublicKeyRetrieval=true`).warnings.join(' ')).not.toContain('Server public key');
  });

  it('is not named for a database that does not run here', () => {
    expect(writer('jdbc:oracle:thin:@db.example:1521:LAB?ssl=true').warnings).toEqual([expect.stringContaining('will not deploy')]);
  });

  it('of SQL Server is left for a person to check', () => {
    expect(destinationSettings(writer('jdbc:sqlserver://db.example:1433;databaseName=lab;encrypt=true'))).not.toHaveProperty('tls');
    expect(writer('jdbc:sqlserver://db.example:1433;databaseName=lab;encrypt=true').warnings).toEqual([expect.stringMatching(/only the host, port and database are imported.*turn TLS on/)]);
  });
});
