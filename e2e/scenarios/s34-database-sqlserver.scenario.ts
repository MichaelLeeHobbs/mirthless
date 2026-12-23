// Mirth's default SQL Server driver, with its URL and its call of a procedure as Mirth exports them. Needs SQL Server, for
// someone who accepts Microsoft's licence:
// MSSQL_ACCEPT_EULA=Y docker compose -f docker/docker-compose.yml --profile test-sqlserver up -d --wait sqlserver-test

import { expect } from '@playwright/test';
import { channelExport, dbReader, dbWriter } from './support/mirth-xml.js';
import { SQLSERVER, sqlServer } from './support/sqlserver.js';
import { scenario, mirthId } from './support/scenario.js';

scenario('S34 Database Reader and Writer on SQL Server move orders and call a procedure', async (api) => {
  await sqlServer(`IF DB_ID('${SQLSERVER.database}') IS NULL CREATE DATABASE ${SQLSERVER.database}`, 'master');
  await sqlServer('DROP TABLE IF EXISTS s34_orders, s34_results; DROP PROCEDURE IF EXISTS s34_store');
  await sqlServer("CREATE TABLE s34_orders (id INT IDENTITY PRIMARY KEY, patient NVARCHAR(40), dose DECIMAL(19, 4), status VARCHAR(10) DEFAULT 'NEW')");
  await sqlServer('CREATE TABLE s34_results (patient NVARCHAR(40), dose DECIMAL(19, 4))');
  await sqlServer('CREATE PROCEDURE s34_store @patient NVARCHAR(40), @dose DECIMAL(19, 4) AS INSERT s34_results VALUES (@patient, @dose)');
  await sqlServer("INSERT s34_orders (patient, dose) VALUES (N'Łukasz', 123456789012345.6789), (N'Zoë', 0.5)");
  const database = {
    driver: 'com.microsoft.sqlserver.jdbc.SQLServerDriver',
    url: `jdbc:sqlserver://${SQLSERVER.host}:${String(SQLSERVER.port)};databaseName=${SQLSERVER.database};encrypt=false`,
    username: SQLSERVER.user,
    password: SQLSERVER.password,
  };

  await api.importAndDeploy(channelExport({
    id: mirthId(34),
    name: 'S34 Orders on SQL Server',
    source: {
      name: 'sourceConnector',
      ...dbReader(database, "SELECT id, patient, dose FROM s34_orders WHERE status = 'NEW' ORDER BY id", "UPDATE s34_orders SET status = 'SENT' WHERE id = ${id}"),
      inbound: 'XML',
      steps: [{ name: 'Fields', script: "$c('patient', msg.patient);\n$c('dose', msg.dose);" }],
    },
    destinations: [{ name: 'Store', ...dbWriter(database, '{call s34_store(${patient}, ${dose})}') }],
  }), ['S34 Orders on SQL Server']);

  await expect.poll(() => sqlServer('SELECT patient, CAST(dose AS VARCHAR(30)) FROM s34_results ORDER BY dose DESC'))
    .toEqual([['Łukasz', '123456789012345.6789'], ['Zoë', '0.5000']]);
  await expect.poll(() => sqlServer('SELECT status FROM s34_orders')).toEqual([['SENT'], ['SENT']]);
});
