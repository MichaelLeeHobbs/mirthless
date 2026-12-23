import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type * as Tedious from '../../../packages/connectors/node_modules/tedious/lib/tedious.js';
import { INTEGRATION_WAIT_MS } from '../../../packages/server/test/time-budgets.js';

// The connector's driver, but not the connector: its own copy at the root would need the same exact version.
const { Connection, Request } = createRequire(resolve('packages/connectors/package.json'))('tedious') as typeof Tedious;

/** Those of the compose service `sqlserver-test`. */
export const SQLSERVER = { host: '127.0.0.1', port: 14330, user: 'sa', password: 'Mirthpw-1', database: 'scenarios_partner' } as const;

/** The rows of one batch, each as its values. */
export async function sqlServer(text: string, database: string = SQLSERVER.database): Promise<readonly unknown[][]> {
  const connection = new Connection({
    server: SQLSERVER.host,
    authentication: { type: 'default', options: { userName: SQLSERVER.user, password: SQLSERVER.password } },
    options: { port: SQLSERVER.port, database, encrypt: false, connectTimeout: INTEGRATION_WAIT_MS, requestTimeout: INTEGRATION_WAIT_MS },
  });
  try {
    await new Promise<void>((done, fail) => { connection.connect((err) => { if (err) fail(err); else done(); }); });
    return await new Promise((done, fail) => {
      const rows: unknown[][] = [];
      const request = new Request(text, (err) => { if (err) fail(err); else done(rows); });
      request.on('row', (columns: readonly { readonly value: unknown }[]) => { rows.push(columns.map(({ value }) => value)); });
      connection.execSqlBatch(request);
    });
  } finally {
    connection.close();
  }
}
