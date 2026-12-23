# Upgrade Procedure

GalvaniGraph applies schema changes through **Drizzle migrations**. The golden rule:

> **Always back up the database, then run migrations, before starting the new server
> version.** Never point a new binary at an un-migrated database and never point an old
> binary at a database migrated by a newer version.

What a single change needs from you is in the sections below, and for newer changes in [upgrade-notes](upgrade-notes/).

## How migrations run

- **Docker (production):** the server container's entrypoint
  (`docker/server-entrypoint.sh`) runs `node packages/server/migrate.mjs` on every
  start, *before* the server boots. It migrates as the table owner (`MIGRATION_DATABASE_URL`), then grants the server's own role (`DATABASE_URL`) and checks it; see [Database roles](#database-roles). Migrations are **fail-loud** — if a migration
  or the role step errors, the container exits and the server never serves against a half-migrated
  schema or as the wrong role. It then runs an idempotent seed unless `SEED_ON_START=false`. The seed creates the admin user,
  roles, permissions and default settings only; demo channels and data are seeded only when
  `SEED_DEMO_DATA=true`.
- **Roles:** a user's permissions come from their role in code at every request, so an upgrade that changes a role applies to existing users at once. Check the matrix in [Access control](../user/access-control.md#role-and-permission-matrix) after upgrading.
- **Local / non-Docker:** run `pnpm db:migrate` yourself before `pnpm start` /
  `pnpm dev`.

Migrations use `drizzle-orm`'s migrator reading the `.sql` files and
`meta/_journal.json` from `packages/server/src/db/migrations` (copied to
`packages/server/migrations` in the image). Applied migrations are tracked in Postgres,
so re-running is a no-op — safe and idempotent.

## Database roles

The Docker stack uses two Postgres roles (D-307):

- **Owner** (`POSTGRES_USER`, default `galvanigraph`): the superuser the Postgres image creates. It owns every table and runs only the migration step at container start.
- **Server** (`POSTGRES_APP_USER`, default `galvanigraph_app`, password `POSTGRES_APP_PASSWORD`): the role the server connects as. It owns no application table, so it cannot alter, empty, drop or disable triggers on any of them, and a leaked connection string or an injected statement cannot either. The one thing it owns is the job queue's `pgboss` schema (below).

On every start the migration step, as the owner, creates the server role if it is missing, sets its password from `POSTGRES_APP_PASSWORD`, and grants it exactly this (`packages/server/src/db/runtime-role.ts`):

| Grant | Why |
|---|---|
| `CONNECT` on the database, `USAGE` on schema `public` | To log in and see the tables |
| `SELECT, INSERT, UPDATE, DELETE` on every table in `public` | Channels, users, settings, messages and the rest; `DELETE` is for the data pruner, deleting messages, sessions, map entries and the like |
| Only `SELECT, INSERT` on `events` | The audit trail is appended and read, never rewritten or deleted row by row |
| `EXECUTE` on `purge_events(integer)` | **Purge Old Events** on the Events page. This owner function (migration 0016) deletes only events at least one day old, the minimum the API allows, so a stolen connection cannot erase recent events |
| `EXECUTE` on `purge_deleted_channel(uuid)` | **Deleted channels** on the Data pruner page. Only a table's owner may empty it at once. This owner function (migration 0029) empties the five message tables of one channel that is deleted, and nothing else |
| `USAGE` on every sequence in `public` | `nextval()` for the serial ids |
| `EXECUTE` on `create_channel_partitions(uuid)` | Only a table's owner may add a partition to it. This owner function (migration 0016) creates the six message partitions of a channel that exists, and nothing else |
| Default privileges for tables and sequences the owner creates later | The partitions that function creates, and the next migration's tables, get the same grants at once |
| Ownership of schema `pgboss` and everything in it | The job queue (pg-boss, which runs the scheduled data pruner) creates, migrates and maintains its own tables while the server runs. Migration 0016 creates the schema, so the role needs no `CREATE` on the database. The schema holds no PHI, and owning it gives no rights outside it. On an install whose server ran as the owner, the step hands over the tables pg-boss made, jobs included |

Nothing grants `TRUNCATE`, `REFERENCES`, `TRIGGER` or `CREATE` on `public`. The step revokes table and sequence grants before granting, so the list above is the whole of what the role holds on them, and revokes `EXECUTE` on the owner functions from `PUBLIC` again in case a restore dropped that. It sets the password as a SCRAM-SHA-256 verifier computed in the container, so the password itself never reaches Postgres or its logs.

The container stops instead of starting when the server role is the owner (`POSTGRES_APP_USER` set to the owner's name), has superuser, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS, or is a member of any role (a member can `SET ROLE` to it even without inheriting its rights, for example to the owner, a superuser role or `pg_read_server_files`), and when `POSTGRES_APP_PASSWORD` equals `POSTGRES_PASSWORD`. After granting, it connects as the server role and checks the same again. Change `POSTGRES_APP_PASSWORD` and restart to rotate the password.

### Upgrading an install from before the split

An install created before this change runs the server as the superuser. After `git pull`, `docker compose up` stops with `required variable POSTGRES_APP_PASSWORD is missing a value` and changes nothing until you set it:

1. Back up, as for any upgrade.
2. Add a new password to `.env`, next to `POSTGRES_PASSWORD`, letters and digits only: `POSTGRES_APP_PASSWORD=<openssl rand -hex 24>`. Remove any `DATABASE_URL=` line from `.env`; the compose file builds it.
3. `docker compose -f docker/docker-compose.prod.yml up -d --build`.
4. Check the server log for `[migrate] the server runs as "galvanigraph_app", which owns no application tables`, and that the server's connections use that role:

   ```bash
   docker exec galvanigraph-db-prod psql -U galvanigraph -d galvanigraph \
     -c "SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid();"
   ```

The application tables, and the partitions the old server created, stay owned by the owner; only the `pgboss` schema changes owner, and nothing is moved or rewritten. To go back to the previous version, check out its compose file: it connects as the owner again, and the unused role does no harm.

**The empty test database.** The production compose used to mount `docker/init-db`, so every production volume also got an empty `galvaniflow_test` database (`mirthless_test` on older volumes), meant only for the dev stack's tests. It no longer does. Nothing uses that database in production; once you have checked it is empty, you may drop it yourself (for example `DROP DATABASE galvaniflow_test;` as the owner). The upgrade leaves it alone.

**Running the image another way** (your own compose file, Kubernetes): set `MIGRATION_DATABASE_URL` to the owner's connection string and `DATABASE_URL` to the server role's. The container refuses to start without `MIGRATION_DATABASE_URL`, or when `DATABASE_URL` connects as a superuser or the owner.

**Local / non-Docker:** `pnpm dev` and `pnpm db:migrate` still use one `DATABASE_URL`, the dev superuser. A non-Docker production install should create a separate login role and grant it the table above as the table owner; `runtime-role.ts` holds the exact statements.

## ⚠️ Migration 0007 is data-destructive (pre-1.0 only)

Migration `0007_partition_message_tables.sql` **drops and recreates all six message
tables** (`messages`, `message_content`, `connector_messages`, `message_attachments`,
`message_custom_metadata`, and the stats table) to convert them to LIST-partitioned
tables. **It does not copy existing rows** — any message history present before 0007
is permanently lost when it runs.

This is intentional for the pre-1.0 phase (there is no production data to preserve yet).
If you are upgrading an install that predates 0007 and has message history you care
about, **export it first** (per-channel message export or a full `pg_dump`), because the
migration will not migrate it for you. From 1.0 onward, migrations will be data-preserving.

## A restart redeploys what was deployed (#225)

From migration 0026 the server records what each deploy deployed: the channel, the code templates compiled into it and the global scripts. A restart redeploys that record, so configuration saved but not deployed no longer goes live when the server restarts (D-328).

An install upgrading to it has no records yet. On the first start after the upgrade, each channel that was enabled when the migration ran has its saved configuration deployed and recorded, once, so it comes back as it did before. Each one is logged and recorded as a `CHANNEL_DEPLOYMENT_ADOPTED` WARN event. That start still runs whatever was saved, so **before upgrading, deploy or revert every channel, code template and global script with saved changes you have not deployed**.

After that start:

- A channel comes back as it was last deployed. A code template or global script change reaches a channel only when the channel is deployed again.
- A channel you undeploy stays undeployed after a restart. So does one whose script hung the server, until it is deployed again ([operations](resource-and-observability.md#a-script-that-hangs-the-server)).
- An enabled channel that has never been deployed is not deployed at startup; the log and a `CHANNEL_NOT_REDEPLOYED` event name it. This includes channels restored from a backup onto a new server: deploy them after the restore.
- Enabling or disabling a channel needs `channels:deploy`.

## HTTP sources refuse bodies they used to store damaged (#335)

An HTTP source used to decode every request body without checking it, so text in another charset, a compressed body or a binary one was stored with its bytes replaced by U+FFFD and answered with the success status. It now keeps a body whole or refuses it (D-334):

- A body that is not valid UTF-8 and whose Content-Type declares no charset gets 415 and is not stored. A sender of ISO-8859-1 or Windows-1252 text must declare it (`Content-Type: text/plain; charset=ISO-8859-1`), or the source's Body Charset (`bodyCharset`) must be set to `latin1` or `windows-1252` and the channel deployed again. A body that is not valid in the charset it declares gets 415 as well.
- A binary body (a PDF, an image, a form with a file in it) is not valid UTF-8, so it gets 415. To keep it, set `bodyCharset` to `base64`; every message of that channel is then base64 text, so its scripts and destinations must expect that.
- A body with `Content-Encoding` `gzip`, `deflate` or `br` is decompressed, and `maxBodyBytes` also limits its decompressed size. Any other coding gets 415, a `Transfer-Encoding` other than `chunked` gets 501, and a body that does not decompress gets 400.
- Text that holds U+0000 is taken, as before. PostgreSQL cannot store it in plain, so a channel that stores its content without encryption still answers `errorStatusCode` to it; a binary body needs `base64`, not `latin1` or `windows-1252`.

A channel whose stored messages contain U+FFFD likely has such a sender. A refused sender gets the reason in the response, and the server logs a warning that starts `Refused a request body` with its address and Content-Type. A `charset` saved by an older editor is still ignored.

**Going back** to a version before this one: it refuses to deploy a channel that has `bodyCharset`, and the editor writes `bodyCharset` into every HTTP source created after the upgrade, `utf-8` included. The editor cannot remove a property, so before going back remove `bodyCharset` from those channels' `sourceConnectorProperties` through the API (`PUT /api/v1/channels/:id`) and deploy them, since a restart deploys what was last deployed. This lists them:

```sql
SELECT id, name, source_connector_properties->>'bodyCharset' AS body_charset
FROM channels WHERE source_connector_type = 'HTTP' AND source_connector_properties ? 'bodyCharset';
```

## Stricter connector properties (#115)

Connector properties moved, one connector type at a time, to a schema in `packages/core-models` that refuses keys it does not list and values of the wrong type. A channel that deployed before can then fail its deploy, including the auto-deploy at server start, with `Invalid source connector properties for <TYPE>: ...` or `Invalid destination connector properties for <TYPE>: ...`. The message names the key. Nothing in the database is changed; edit the channel's properties and deploy again. `docs/user/connector-reference.md` lists the keys each type accepts.

**TCP_MLLP** is the first. Channels saved by this app's own editor keep deploying. From 2026-02 to 2026-07 the TCP/MLLP forms saved `receiveTimeout`, `bufferSize`, `keepConnectionOpen`, `transmissionMode` and `sendTimeout`, which no connector reads; the schema drops those five keys. It also reads a charset name in any case and maps the names that editor saved: `UTF-8` and `utf8` become `utf-8`, `ISO-8859-1` becomes `latin1`, `US-ASCII` becomes `ascii`, and `UTF-16LE` becomes `utf16le`. Nothing in the database is rewritten. A channel saved with `ISO-8859-1` or `US-ASCII` used to deploy and then fail on its first message, because Node has no encoding by those names; it now works.

A TCP_MLLP channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. a misspelling such as `maxConnection` or a key left over from another connector type. Before, such a key was ignored.
- a `charset` that is none of the above, e.g. `windows-1252`.
- a number that is not a whole number, written as a number or as digits (e.g. `maxConnections: "ten"`), or a timeout or size below 1. Before, a value that wasn't a number was replaced by the default without a word, and a `responseTimeout` of 0 made every send time out at once.
- a `tls` that is not an object, `false` or `null`, a PEM field that is not text, or a key inside `tls` that `docs/ops/tls-and-phi.md` doesn't list.

Before upgrading, you can list the keys the schema would refuse with this `psql` query. It checks key names only, not values:

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'TCP_MLLP'
  AND k NOT IN ('host','port','maxConnections','responseMode','charset','maxFrameBytes','frameStart','frameEnd','tls','processBatch',
                'receiveTimeout','bufferSize','keepConnectionOpen','transmissionMode','sendTimeout');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'TCP_MLLP'
  AND k NOT IN ('host','port','maxConnections','responseTimeout','acquireTimeoutMs','charset','frameStart','frameEnd','tls','template',
                'receiveTimeout','bufferSize','keepConnectionOpen','transmissionMode','sendTimeout');
```

**HTTP** is the second. Channels saved by this app's own editor keep deploying. The old HTTP forms saved keys no connector reads: `contextPath`, `methods` and `charset` on the source (2026-02 to 2026-07), `charset` on the destination (2026-03 to 2026-07). The schema drops them, so the source still serves `/` and `POST` as before. On 2026-07-14 the destination form saved empty inline-PEM fields (`ca`, `cert`, `key`) inside `tls`; empty ones are dropped too. A method is read in any case (`put` is `PUT`). Nothing in the database is rewritten.

One behaviour changes without a deploy error. The 2026-03 to 2026-07 destination form saved `headers` as text. The editor has shown that text as `Name: value` lines since then, but the connector sent one junk header per character (`0`, `1`, ...). The text is now read the way the editor shows it, so those headers are sent as written. Empty header text sends none, as before.

An HTTP channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. a misspelling such as `responseStatus`. Before, such a key was ignored.
- a source `path` that doesn't start with `/`. Before, it deployed and answered 404 to every request.
- a `method` other than GET, POST, PUT, PATCH or DELETE; a source takes HEAD and OPTIONS too, and several.
- a `responseStatusCode` (unless it holds a `${name}`) or `errorStatusCode` outside 100 to 599, a `maxBodyBytes` below 1, or a destination `responseTimeout` below 1. Before, a value that wasn't a number was replaced by the default without a word, and a `responseTimeout` of 0 failed every send at once (the editor wrongly said 0 meant no timeout).
- an `auth` whose `type` is not `BASIC` or `TOKEN`, header, `parameters` or `basicAuth` values that are not text, or a `scheme` other than `HTTP` or `HTTPS`.
- an `auth` guard missing a credential: `BASIC` without a non-empty `username` and `password`, or `TOKEN` without a non-empty `token`. Before, a `BASIC` guard with no username or password accepted a request with empty ones, so the channel was open to anyone who could reach the port (#207). Set the credentials, or remove `auth` if the channel was meant to be open.
- a `tls` that is not an object, `false` or `null`, or a key inside it the table doesn't list. That includes a destination `tls` with inline PEM pasted into `ca`, `cert` or `key`; pick the certificates from the store instead (`tls.caCertId`, `tls.clientCertId`).

Before upgrading, list the keys the schema would refuse:

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'HTTP'
  AND k NOT IN ('host','port','path','matchSubpaths','method','responseContentType','responseStatusCode','errorStatusCode',
                'maxBodyBytes','bodyCharset','auth','scheme','tls','processBatch','contextPath','methods','charset');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'HTTP'
  AND k NOT IN ('url','method','headers','parameters','basicAuth','auth','contentType','responseTimeout','scheme','tls','template','charset');
```

**DATABASE** is the third. Channels saved by this app's own editor keep deploying: the Database Reader and Writer forms have saved the same keys since 2026-03, plus `tls` since 2026-11, so there is nothing to drop or map. Nothing in the database is rewritten.

Two things now deploy that didn't. `port` is no longer required: with none set, the connector uses the vendor's port (5432 for PostgreSQL, 3306 for MySQL), as the registry always did. A Database Reader imported from Mirth with no port in its JDBC URL used to fail its deploy with `port: expected number`; it now deploys. A port written as digits (`"5432"`, e.g. a resolved configuration reference) is also accepted.

A DATABASE channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. a misspelling such as `pollingInterval`. Before, such a key was ignored. Channels imported from Mirth between 2026-03-03 and 2026-11-12 carry `url` and `driver` (and a reader's SELECT under `query`). They deployed once someone filled in the host, database and query in the editor, which cannot remove keys, so the schema drops `url`, `driver` and a reader's `query` (#227). Those channels keep deploying with the edits made to them; nothing in the database is rewritten. A reader nobody gave a `selectQuery` never deployed and still refuses, naming `selectQuery`: its old `query` is not used, because starting it would run a SELECT nobody sees, with no update query, reading the same rows again every poll.
- a `vendor` other than `postgresql` or `mysql`. That refused before too, with the same message.
- an empty or blank `host`, `database`, `selectQuery` or `query`, or a `port` outside 1 to 65535.
- an `updateMode` other than `NEVER`, `ALWAYS`, `ON_SUCCESS` or `ONCE`, or any but `NEVER` with an empty `updateQuery`. Before, an unknown mode marked every row as `ALWAYS` does; the empty query failed when the connector deployed, without naming the key.
- a `pollingIntervalMs` that is not a whole number from 100 to 2147483647. Before, a value that wasn't a number became 5000 without a word.
- a `tls`, `useTransaction` or `returnGeneratedKeys` that is not `true` or `false`, or a `username` or `password` that is not text. Before, a `tls` of `"true"` connected in plaintext.
- a `rowFormat` other than `JSON`.

Before upgrading, list the keys the schema would refuse:

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'DATABASE'
  AND k NOT IN ('vendor','host','port','database','username','password','tls',
                'selectQuery','updateQuery','updateMode','pollingIntervalMs','rowFormat','processBatch',
                'url','driver','query');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'DATABASE'
  AND k NOT IN ('vendor','host','port','database','username','password','tls',
                'query','useTransaction','returnGeneratedKeys','template','url','driver');
```

**FILE** is the fourth. Channels saved by this app's own editor keep deploying: the File Reader and Writer forms have saved the same keys since 2026-03, so nothing is dropped. The charset is read as for TCP_MLLP: any case, and `UTF-8`, `utf8`, `ISO-8859-1`, `US-ASCII` and `UTF-16LE` become `utf-8`, `latin1`, `ascii` and `utf16le`. The FILE defaults saved `UTF-8` until this release, and the 2026-03 to 2026-07 forms offered `ISO-8859-1` and `US-ASCII`. Nothing in the database is rewritten.

A FILE channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. `filePattern` or `fileNameTemplate` (the SFTP connector's names). Before, such a key was ignored.
- a `charset` that is none of the above, even with `binary` on. Before, a binary channel ignored its charset. The other names the connector used to read (`iso8859-1`, `latin-1`, `ucs2`, `ucs-2`, `binary`, `base64`, `hex`) now refuse too; the editor never offered them.
- a `sortBy` other than `NAME`, `DATE` or `SIZE`, or a `postAction` other than `DELETE`, `MOVE` or `NONE`. Before, an unknown sort read files by name, and an unknown post action left each file in place, so the next poll read it again.
- a `pollingIntervalMs` that is not a whole number from 100 to 2147483647, or a `fileAgeMs` that is not a whole number of at least 0. Before, a value that wasn't a number was replaced by the default without a word.
- a `binary`, `checkFileAge`, `tempFileEnabled` or `appendMode` that is not `true` or `false`. Before, any text, `"false"` included, turned the setting on.
- an empty `directory`, `fileFilter` or `outputPattern`. These failed before as well, when the connector deployed, without naming the key. A `directory`, `fileFilter` or `outputPattern` of only spaces now fails too.
- `postAction` `MOVE` with an empty `moveToDirectory`. This failed before as well, without naming the key.
- an `ignoreDot` that is not `true` or `false` (#244). The SFTP source refuses one too.

Three things change without a deploy error, for the FILE source and the SFTP source alike, so that both pick the files a Mirth File Reader picks (#244, D-304). Each makes a source read fewer files, never more, and a file it no longer reads stays in its folder.

- The filter is case-sensitive on every platform, Windows included: `*.hl7` no longer picks up `A.HL7`. Before, matching ignored case. If a channel needs both, write the filter in the case the files arrive in, or run a second channel with the other case's pattern.
- Names starting with `.` are skipped. A channel saved before this release has no `ignoreDot`, and a missing `ignoreDot` means `true`. Turn `ignoreDot` off on a channel that must read dotfiles.
- The FILE source never reads a name ending in `.ignore`, and holds back `<name>` while `<name>.ignore` exists next to it. Remove the `.ignore` file to release it; the next poll reads it.

Before upgrading, list the keys the schema would refuse:

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'FILE'
  AND k NOT IN ('directory','fileFilter','pollingIntervalMs','sortBy','charset','binary','checkFileAge','fileAgeMs',
                'postAction','moveToDirectory','processBatch','ignoreDot');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'FILE'
  AND k NOT IN ('directory','outputPattern','charset','binary','tempFileEnabled','appendMode','template');
```

**JAVASCRIPT** is the fifth. Channels saved by this app's own editor keep deploying: the JavaScript Reader and Writer forms have saved `script` (and the reader `pollingIntervalMs`) since 2026-03, plus `scriptLanguage` since 2026-11-15. Until 2026-11-13 the Mirth importer copied all of a JavaScript Reader's or Writer's Mirth properties into the channel: `pluginProperties`, `pollConnectorProperties` and `sourceConnectorProperties` on a reader, `pluginProperties` and `destinationConnectorProperties` on a writer, or `responseConnectorProperties` and `queueConnectorProperties` from a Mirth 3.0 export. Nothing read them, and the schema drops them, so those channels keep deploying and still poll every 5000 ms. Import such a channel again to get Mirth's polling interval and Process Batch setting, which the importer now maps. Nothing in the database is rewritten.

The importer brings in a connector it has no mapping for as JAVASCRIPT with a warning, and since 2026-11-15 also a connector used in a direction it cannot run in (e.g. SMTP as a source, EMAIL as a destination). Such a stand-in has no `script`, so it never deployed, and still doesn't. An unmapped connector imported before 2026-11-13 also carries the other connector's Mirth properties, which are now refused as well; replace the connector in the editor.

A JAVASCRIPT channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. a misspelling such as `pollingInterval`, or `pollingIntervalMs` on a destination. Before, such a key was ignored.
- a `scriptLanguage` other than `JAVASCRIPT` or `TYPESCRIPT`, e.g. `typescript`. Before, any other value was read as JavaScript, so a TypeScript script written through the API with a misspelled language skipped its deploy type check.
- a `script` of only spaces or line breaks. Before, it deployed and did nothing. An empty `script` failed before as well.
- a `pollingIntervalMs` that is not a whole number from 100 to 2147483647. Below 100 failed before as well, when the connector deployed, without naming the key; a value that wasn't a number became 5000 without a word.
- a `processBatch` that is not `true` or `false`, or a `template` that is not text.

Before upgrading, list the keys the schema would refuse:

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'JAVASCRIPT'
  AND k NOT IN ('script','scriptLanguage','pollingIntervalMs','processBatch',
                'pluginProperties','pollConnectorProperties','sourceConnectorProperties','responseConnectorProperties');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'JAVASCRIPT'
  AND k NOT IN ('script','scriptLanguage','template','pluginProperties','destinationConnectorProperties','queueConnectorProperties');
```

**CHANNEL** is the sixth. Channels saved by this app's own editor keep deploying: the Channel Reader and Writer forms have saved the same keys since 2026-03. From 2026-03-03 to 2026-11-12 the Mirth importer copied all of a Channel Reader's or Writer's Mirth properties: `pluginProperties` and `sourceConnectorProperties` on a reader; `pluginProperties`, `destinationConnectorProperties`, `channelId`, `channelTemplate` and `mapVariables` on a writer (`responseConnectorProperties` and `queueConnectorProperties` from a Mirth 3.0 export). Nothing read them, and the schema drops them. The reader's `channelId` is still set at deploy to the channel's own id. Nothing in the database is rewritten.

A CHANNEL channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. `waitForReply`. Before, such a key was ignored.
- a `waitForResponse` that is not `true` or `false`. Before, any text, `"false"` included, made the writer wait for the target's response.
- a `targetChannelId` of only spaces. An empty one failed before as well.

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'CHANNEL'
  AND k NOT IN ('channelId','processBatch','pluginProperties','sourceConnectorProperties','responseConnectorProperties');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'CHANNEL'
  AND k NOT IN ('targetChannelId','waitForResponse','template','pluginProperties','destinationConnectorProperties',
                'queueConnectorProperties','channelId','channelTemplate','mapVariables');
```

**FHIR** is the seventh. Channels saved by this app's own editor keep deploying: the FHIR form has saved the same keys since 2026-03. The importer never creates a FHIR destination. Nothing in the database is rewritten.

One behaviour changes without a deploy error. From 2026-03-01 to 2026-07-12 the form saved `headers` as text, one `Name: value` per line. The connector sent one junk header per character (`0`, `1`, ...) instead of those headers. The text is now read the way the editor shows it, so those headers are sent as written, as HTTP's have been since its slice.

A FHIR channel now fails to deploy when it has:

- any other key its table doesn't list. Before, such a key was ignored.
- an `authType` other than `NONE`, `BASIC`, `BEARER` or `API_KEY`. Before, an unknown type sent every request with no credentials.
- an auth type without its credentials (`BASIC` without `authUsername` and `authPassword`, `BEARER` without `authToken`, `API_KEY` without `authHeaderName` and `authApiKey`), or a `baseUrl` that is not an absolute URL. These failed before as well, when the connector deployed, without naming the key. A credential of only spaces now fails too; before, it was sent.
- a `method` other than `POST` or `PUT`, or a `format` other than `json` or `xml`. Before, any other format was sent as XML.
- a `timeout` that is not a whole number from 1 to 2147483647. Before, 0 failed every send at once, and a value that wasn't a number became 30000 without a word.
- `headers` whose values are not text, or a credential that is not text.

```sql
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'FHIR'
  AND k NOT IN ('baseUrl','resourceType','method','authType','authUsername','authPassword','authToken','authHeaderName',
                'authApiKey','format','timeout','headers','template');
```

**SMTP** is the eighth. Channels saved by this app's own editor keep deploying: the SMTP form has saved the same keys since 2026-03, plus `requireTLS` and `attachments` since 2026-07-15, and the importer writes only keys the connector reads. Nothing in the database is rewritten.

Two things now deploy that didn't: `port` written as digits, e.g. a `${smtpPort}` configuration reference, which resolves to text, and no `port` at all, which now means 587. Before, deploy refused both with `port: expected number` or a missing `port`.

An SMTP channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. `user` or `password` (the names are `authUser` and `authPass`). Before, such a key was ignored; with `user`, the mail went out with no login.
- an attachment that is not an object with text `filename` and `content` and optional text `mimeType`, or one with another key. Before, such an entry was skipped without a word.
- a `secure`, `requireTLS` or `attachContent` that is not `true` or `false`. Before, any text, `"false"` included, turned the setting on.
- a `contentType` other than `text/plain` or `text/html`, or a `port` outside 1 to 65535.
- an empty or blank `host`, `from` or `to`. An empty one failed before as well, when the connector deployed, without naming the key; one of only spaces now fails too. `from` is now marked required in the reference.

```sql
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'SMTP'
  AND k NOT IN ('host','port','secure','requireTLS','authUser','authPass','from','to','cc','bcc','subject','bodyTemplate',
                'contentType','attachContent','attachments','template');
```

**DICOM** is the ninth. Channels saved by this app's own editor keep deploying: the DICOM forms have saved the same keys since 2026-03. Until it mapped DICOM on 2026-11-16 (#171), the Mirth importer copied all of a DICOM Listener's or Sender's Mirth properties (`applicationEntity`, `localHost`, `dest`, `tls`, `keyStorePW`, `stgcmt` and some 30 more, listed in `packages/core-models/src/schemas/dicom-connector.schema.ts`). Nothing reads them, and the schema drops them, so an imported Sender (whose `host` and `port` have the same names here) keeps deploying, and so does a Listener once its port and storage directory were filled in. Nothing in the database is rewritten. A channel imported since then has the DICOM keys themselves (D-301).

One behaviour changes without a deploy error. An imported DICOM Sender also carries Mirth's default template, `${DICOMMESSAGE}`. Since 2026-11-12 the engine has sent a destination's template instead of the message, so every send from such a channel failed: the text `${DICOMMESSAGE}` is not a DICOM file. The engine and the schema now treat that one template as no template (`destinationTemplate` in core-models), so the message itself is sent, as in Mirth. Mirth's `applicationEntity` is still not mapped to `calledAETitle`; set the called AE title by hand ([#171](https://github.com/MichaelLeeHobbs/mirthless/issues/171)).

A DICOM channel now fails to deploy when it has:

- any other key its table doesn't list. Before, such a key was ignored.
- an imported Mirth `tls` setting other than `notls` (`aes`, `3des` or `without`). This connector has no TLS, so before, such a channel connected in plaintext without a word. Remove `tls` only if plaintext is acceptable on that network.
- a `dispatchMode` other than `PER_FILE` or `PER_ASSOCIATION`, a `postAction` other than `DELETE`, `MOVE` or `NONE`, or a destination `mode` other than `single` or `multiple`.
- a number that is not a whole number (digits as text are read), a negative timeout, retry count, delay or `maxAssociations`, or a timeout above 2147483647. Before, a value that wasn't a number became the default without a word, and number text with a sign or a dot (`+5`, `30000.`) was read as a number.
- a `storageDir` or `host` of only spaces. An empty one, a port outside 1 to 65535, an AE title longer than 16 characters, a `minPoolSize` below 1, a `maxPoolSize` below `minPoolSize`, and `MOVE` without `moveToDirectory` failed before as well, when the connector deployed, without naming the key.

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'DICOM'
  AND k NOT IN ('port','storageDir','aeTitle','minPoolSize','maxPoolSize','connectionTimeoutMs','maxInstanceBytes','dispatchMode',
                'postAction','moveToDirectory','processBatch');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'DICOM'
  AND k NOT IN ('host','port','calledAETitle','callingAETitle','mode','maxAssociations','maxRetries','retryDelayMs','timeoutMs','template');
```

These queries also list the Mirth keys the schema drops; compare what they print with the list in `dicom-connector.schema.ts`.

**EMAIL** is the tenth. Channels saved by this app's own editor keep deploying: the Email form has saved the same keys since 2026-03, and the importer never creates an EMAIL source. Nothing in the database is rewritten. `port` no longer needs to be set (993 by default), and digits as text are read.

An EMAIL channel now fails to deploy when it has:

- any other key its table doesn't list. Before, such a key was ignored.
- a `secure` that is not `true` or `false`. Before, any text, `"false"` included, turned it on.
- a `postAction` other than `DELETE`, `MARK_READ` or `MOVE`, or a `pollingIntervalMs` above 2147483647.
- a `host`, `username`, `password` or `folder` of only spaces. An empty one, `POP3`, a polling interval below 1000 ms, and `MOVE` without `moveToFolder` failed before as well, when the connector deployed, without naming the key.

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'EMAIL'
  AND k NOT IN ('host','port','secure','username','password','protocol','folder','pollingIntervalMs','postAction','moveToFolder',
                'subjectFilter','includeAttachments','processBatch');
```

**SFTP** is the eleventh. Channels saved by this app's own editor keep deploying: the SFTP forms have saved the same keys since 2026-07 (`charset` since 2026-11-11), and the importer writes only keys the connector reads. Nothing in the database is rewritten. The charset is read as for FILE: `utf-8`, `latin1`, `ascii` or `utf16le` in any case, with `UTF-8`, `utf8`, `ISO-8859-1`, `US-ASCII` and `UTF-16LE` mapped onto them.

An SFTP channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. `fileFilter` or `outputPattern` (the FILE connector's names). Before, such a key was ignored.
- a `charset` that is none of the above. The other names the connector used to read (an empty charset, `iso8859-1`, `latin-1`, `ucs2`, `ucs-2`, `base64`, `hex`, `binary`) now refuse too; the editor never offered them.
- an `appendMode` that is not `true` or `false`. Before, any text, `"false"` included, turned it on. A `strictHostKey` that is not `true` or `false` failed before as well.
- a `pollingIntervalMs` or `minFileAgeMs` that is not a whole number, a negative `minFileAgeMs`, or a polling interval above 2147483647. Before, a value that wasn't a number became the default without a word, and number text with a sign or a dot was read as a number.
- a `host`, `username`, `remoteDirectory`, `filePattern`, `fileNameTemplate` or `moveToDirectory` of only spaces. An empty one, no password or private key, host key checking with no host key, and `MOVE` without a directory failed before as well.

```sql
SELECT id, name, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE source_connector_type = 'SFTP'
  AND k NOT IN ('host','port','username','password','privateKey','passphrase','remoteDirectory','strictHostKey','hostKey',
                'filePattern','pollingIntervalMs','afterProcessing','moveToDirectory','minFileAgeMs','charset','processBatch');
SELECT channel_id, name, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE connector_type = 'SFTP'
  AND k NOT IN ('host','port','username','password','privateKey','passphrase','remoteDirectory','strictHostKey','hostKey',
                'fileNameTemplate','tempFileEnabled','appendMode','template');
```

**KAFKA** and **AMQP** come last. They have had a core-models schema since they shipped, but it dropped a key it did not list instead of refusing it; now it refuses it, like every other type. Their forms have saved the same keys since they reached `main` on 2026-11-15, and the importer never creates them, so channels saved by the editor keep deploying. Nothing in the database is rewritten. The Kafka destination's record key has always been `messageKey` on `main`; a channel saved with `key` on the pre-release branch now fails and needs it renamed.

A KAFKA or AMQP channel now fails to deploy when it has:

- any other key its table doesn't list, e.g. `key`, `prefetch` or `persistent`, or a key inside `tls` other than `caCertId`, `clientCertId` and `rejectUnauthorized` (such as pasted PEM). Before, such a key was dropped without a word.
- an AMQP `port` or a `maxStoreAttempts` of `true`, or text other than plain digits (`"0x1628"`, `"5.672e3"`). Before, `true` was read as 1 and such text as the number it spells.

```sql
SELECT id, name, source_connector_type, k AS unknown_key FROM channels, jsonb_object_keys(source_connector_properties) k
WHERE (source_connector_type = 'KAFKA'
       AND k NOT IN ('brokers','clientId','useTls','tls','saslMechanism','saslUsername','saslPassword','topic','groupId',
                     'startFrom','charset','maxStoreAttempts','processBatch'))
   OR (source_connector_type = 'AMQP'
       AND k NOT IN ('host','port','vhost','username','password','useTls','tls','queue','charset','maxStoreAttempts','processBatch'));
SELECT channel_id, name, connector_type, k AS unknown_key FROM channel_connectors, jsonb_object_keys(properties) k
WHERE (connector_type = 'KAFKA'
       AND k NOT IN ('brokers','clientId','useTls','tls','saslMechanism','saslUsername','saslPassword','topic','messageKey','headers','template'))
   OR (connector_type = 'AMQP'
       AND k NOT IN ('host','port','vhost','username','password','useTls','tls','exchange','routingKey','headers','contentType','template'));
-- Keys inside tls, both directions:
SELECT id, name, k AS unknown_tls_key FROM channels, jsonb_object_keys(source_connector_properties->'tls') k
WHERE source_connector_type IN ('KAFKA','AMQP') AND jsonb_typeof(source_connector_properties->'tls') = 'object'
  AND k NOT IN ('caCertId','clientCertId','rejectUnauthorized');
SELECT channel_id, name, k AS unknown_tls_key FROM channel_connectors, jsonb_object_keys(properties->'tls') k
WHERE connector_type IN ('KAFKA','AMQP') AND jsonb_typeof(properties->'tls') = 'object'
  AND k NOT IN ('caCertId','clientCertId','rejectUnauthorized');
```

## Roles become rows (#265)

Migrations 0018 to 0020 move roles from code into the database (D-310). 0018 creates the `roles`, `role_permissions` and `assignments` tables, writes the built-in roles, and gives every user one all-channel assignment of the role in `users.role`, so nobody's access changes. 0019 drops `users.role` and the unused `user_permissions` table, and 0020 allows only one admin role.

The previous version reads `users.role` on every request, so it cannot run against an upgraded database. Going back needs the pre-upgrade dump (see [Rollback](#rollback)). Server backups made after the upgrade list each user's `roles` instead of one `role`, and an older server refuses to restore them.

## DICOM paths limited to FILE_CONNECTOR_ROOTS (#313)

A DICOM Listener's `storageDir` and `moveToDirectory`, and the file a DICOM Sender sends, must now be under `FILE_CONNECTOR_ROOTS`, as File connectors' directories have been since D-315 (D-326). A Listener outside the roots, or on a server with `FILE_CONNECTOR_ROOTS` unset, refuses to deploy; a Sender asked to send a file outside them errors that message. Before upgrading, add each DICOM storage and move-to directory to `FILE_CONNECTOR_ROOTS`, or move it under a root. These list them:

```sql
SELECT id, name, source_connector_properties->>'storageDir' AS storage_dir,
       source_connector_properties->>'moveToDirectory' AS move_to
FROM channels WHERE source_connector_type = 'DICOM';
```

A Listener also refuses an instance whose SOP Instance UID is not a DICOM UID (digits and dots, at most 64 characters), answering the sender with a C-STORE failure instead of storing it.

## DICOM settings that did nothing are gone (#154)

The editor no longer shows the Listener's pool sizes or the Sender's mode and maximum associations: the connector never used them. A saved channel that has `minPoolSize`, `maxPoolSize`, `mode` or `maxAssociations` keeps deploying; validation drops the keys, whatever their values, so a `maxPoolSize` below `minPoolSize` no longer fails a deploy. Nothing in the database is rewritten.

## Backups taken with `docker exec -t` can't be restored (#361)

Until 2026-11-23 the backup commands on this page and in [Backup & restore](backup-restore.md) wrote dumps that can't be restored. Take a new backup with `docker/backup.sh`, change any cron job or script that runs `pg_dump` through `docker exec -t`, and [repair the dumps you still need](backup-restore.md#dumps-taken-with-docker-exec--t).

## Backups carry a code template's language, and the server gets time to stop (#419)

A server backup left out whether a code template is JavaScript or TypeScript, so a TypeScript template restored onto another server became JavaScript, which is not type-checked. If you restored a backup like that, set those templates back to TypeScript. Take a new backup after the upgrade: one made before it restores a template the server does not have as JavaScript.

The production compose file now gives the server 45 seconds to stop (`stop_grace_period`). Docker's default of 10 cut off the 30 it uses to let the messages under way end. Add it to a compose file of your own. The container from before the upgrade still has the old limit, so stop it yourself before step 3 of the [upgrade](#standard-upgrade-docker): `docker compose -f docker/docker-compose.prod.yml stop -t 45 server`.

## A disabled account's email is locked (#419)

`PUT /api/v1/users/:id` answers 409 when it would change the email address of a disabled account, unless it also enables the account. A script that frees the address of someone who left must send `enabled: true` and the new address in one request and disable the account again at once: the person can sign in with their old password between the two. Nothing already stored changes, and the API keys that were disabled with the person stay disabled.

## Alert email signs in over TLS only (#358)

With `smtp.auth_user` set and `smtp.secure` off, alert email now requires STARTTLS, and it fails if the server does not offer it (before, it signed in over plaintext). Turn on `smtp.secure` if the server takes TLS from the start, or clear `smtp.auth_user` if it needs no sign-in. A value of `smtp.secure` other than `true` or `false` also fails the email; before, it counted as off. Changing `smtp.host` clears the saved password, so type it again in the same save. A script that sets the settings one at a time must set `smtp.host` before `smtp.auth_pass`, on a new install too. The new `smtp.require_tls` setting appears on the Settings page once the seed has run; with `SEED_ON_START=false`, add it with `PUT /api/v1/settings/smtp.require_tls`.

## The Email source's Include Attachments setting is gone (#154)

The receiver never read it: an email arrives as the mail server holds it, attachments included, with the box ticked or not. If you left it off to keep attachments out of message storage, they have been stored all along (#369). A saved channel that has `includeAttachments` keeps deploying; validation drops the key, whatever its value. Nothing in the database is rewritten.

## The Email source keeps every byte of an email (#369)

An email that is not valid UTF-8, such as one in ISO-8859-1 with 8-bit parts, had those bytes replaced by U+FFFD. It is now read with each byte as the character of its number, and `charset` in the source map says `latin1` instead of `utf-8` (D-388). A script that worked around U+FFFD in such emails sees the characters now. With the post-action `DELETE` such an email is marked read, as before. `attachmentCount`, which was always 0, is the number of attachments (null for an email that is made of too much to count). Messages already stored keep their U+FFFD.

## Messages of deleted channels (#202)

Deleting a channel has always kept its messages, and the data pruner left them alone. It no longer does: a channel deleted from now on goes on being pruned by the settings it had (30 days when it had pruning on and no age), at the next scheduled run or **Run Now**. Turn its pruning off before you delete a channel whose messages are to stay; afterwards only an import that brings the channel back changes its settings. Messages that are not processed or wait on a queue are not pruned.

Channels deleted before the upgrade keep their messages: migration 0029 turns their pruning off. The Data pruner page lists every deleted channel that still has messages, and an administrator can remove them there, for a reason and with a record in the audit log (D-389). To have one of them pruned after all, run `UPDATE channels SET pruning_enabled = true, pruning_max_age_days = <days> WHERE id = '<id>';` as the owner.

A custom role or API key with `settings:write` can remove them too. A channel that is being deployed or undeployed can no longer be deleted: the delete is refused, and can be tried again once that is done.

## An alert's regex must compile (#133)

An alert whose regex filter does not compile never fired, and nothing said so. Saving one is now refused with the reason. One saved earlier is kept, still never fires, and logs a warning when a channel it covers deploys: look for "its regex filter does not compile" after the upgrade. Restoring a backup that would create or overwrite such an alert reports it and restores the others; in Skip mode, one the server already has is skipped as before.

## Check alerts on a server with more than 100 channels (#598)

The alert editor showed the first 100 channels by name and saved only those it showed. A channel past them that an alert watched was taken off when someone changed the alert's channels, and an alert left with none watches every channel. The upgrade cannot tell which alerts that happened to, so open the alerts that are for chosen channels, and those that watch every channel, and check that they watch what you mean. The same goes for a deleted channel on a server of any size: an edit took it off, and it stays off when the channel is restored.

## Imports keep stored credentials and script timeouts (#334)

Importing a channel with `OVERWRITE`, or restoring a backup with it, used to clear every connector credential the target had, because the file masks them. It now keeps a stored credential while the connector is the same one and still goes to the same place as the same user, and clears it otherwise ([Credentials](api-automation.md#credentials)). A pipeline that puts the credentials back after each import can stop doing so. A connector an earlier import or restore left without its credential still needs it entered: look for destinations that deploy without one, such as HTTP with an `Authorization` header.

Exports and backups now hold each channel's script timeout. Before, a channel imported as new, or restored onto a fresh server, got 30 seconds whatever it had. If you raised a channel's script timeout before such an import or restore, set it again. A file made before this version has no timeout: a channel it creates gets 30 seconds, and one it overwrites keeps its own.

## Crash recovery runs an interrupted message again as the same message (#401)

Before, a server that stopped again while crash recovery was running a message left a second copy of it, and the next start ran and delivered both. The upgrade stops that from happening, and it can't tell copies that are already there apart: each one is run and delivered once at the first start. If the server has been restarting over and over, disable the affected channels before the upgrade (the API may answer only now and then, so try again), and delete the extra copies in the message browser before you enable and deploy them: they have the same content and read RECEIVED. Keep one, or none if a copy with that content already reads SENT.

## More connector credentials are masked (D-346)

Reads without `channels:write` on the channel, exports and backups now also mask the user name and password in a URL, a URL's query parameters named like a secret, the lines so named in headers saved as text, and settings whose name ends in `PW` or `pwd`. Someone who may change other channels but only read this one sees credentials masked. The answers to creating, saving, cloning, enabling and disabling a channel have them masked for everyone: a script that read them from there must read the channel. Saving a channel that still holds the mask is refused. Before, whoever could read a channel could read those credentials, and so could whoever was given an export or a backup file: replace the ones that matter.

A FHIR destination cannot send with a user name or password in its URL, and an HTTP destination without scheme HTTPS or TLS settings of its own could not before D-474. Each send failed, and the error kept with the message quoted the URL; it no longer does. Neither does the error for a header value with a line break in it. Messages that failed that way before still show the password in their errors, to whoever may read messages.

An import with `OVERWRITE` keeps a credential in a URL or in text headers when the file changes nothing else in that setting ([Credentials](api-automation.md#credentials)). Otherwise, and for a new channel, a masked URL is left out and the connector does not deploy until you enter it.

## The log no longer holds the parameters of a failed statement (D-347)

When a database statement failed, for example during a database restart, its parameters were in the error's text: passwords when saving a channel, a setting or a certificate failed (with the certificate's private key), and message content when storing it failed. The server logged that text. Alerts, events, the errors stored with a message (from a script's use of a collection) and a few API answers (a backup restore's, for one) could carry it too. It now names the statement and the database's error code (the statement has [a field of its own](#the-text-of-a-failed-database-statement-is-shorter-688) since #688). What was written before stays: treat those logs as you treat the database, and replace the passwords and keys they show. The log pages of the web UI did not show them.

## Destinations keep their numbers (#395)

Saving a channel used to number its destinations again from 1, in their order, while queued messages, Resend and `destinationSet` go by the number. After a destination was removed or moved, what waited for one partner could be sent to another. From migration 0028 a destination keeps its number, and no other destination of the channel gets it ([Every destination](../user/connector-reference.md#every-destination), D-348). The numbers channels have now stay as they are.

**Before upgrading**, let the queues empty of any channel whose destinations were renamed, moved, removed or replaced since messages were put on them, or that has two destinations with the same name. Then deploy the channel's saved changes, or undo them. Don't deploy them while messages wait: the version you are upgrading from can send those to another destination. Stop the server before the migration runs (the Docker upgrade does): an old one that goes on saving or deploying channels renumbers them as before.

The number of a message stored before the upgrade does not say which destination it was for, so the migration notes the name that each number has in the deployed version of the channel (in the saved one, if none is recorded). Such a message is sent from a queue, by Resend or after a crash only if it was prepared under that name and no other destination has the name. Renaming a destination after the upgrade changes nothing. A message on a queue that fails this stays there and is reported: reprocess it, then delete it. One the server stopped on while sending it ends in ERROR. For a channel with saved changes that are not deployed, the same goes for messages stored until you deploy them, and they are then sent only to destinations the changes left as they were: same number, name, connector type and settings. A message that is run again after a crash goes to the destinations it is routed to then, unless it was stored before such a deploy.

The migration builds the index of waiting messages again, which reads the whole `connector_messages` table.

**After upgrading:**

- A destination that is switched off no longer sends what is on its queue. Switch it on, or let its queue empty first, if it should be sent.
- Messages that wait for a destination that is switched off, has its queue off or was removed, or that are not known to be for the one with their number, are reported at the first start, also those left there long ago. Nothing is sent or deleted. Look for `QUEUE_HELD` on the Events page.
- `PUT /api/v1/channels/:id` needs the `id` of each destination, and filters and transformers name their destination by that `id`. A script that sends `metaDataId` there, or ids the channel does not have, gets a 400 ([Change a channel](api-automation.md#change-a-channel)).
- An import finds the channel's destinations by the `id` that exports now carry, and can refuse a channel over its numbers ([which ones](api-automation.md#import-it-on-another-server)). A file from before the upgrade is read as before, by number and name.

## File and SFTP: temporary names, moves and changed files (#412)

**An SFTP destination now writes under a temporary name** (`.galvanigraph-<uuid>.tmp` in the same folder) and renames the file, as a FILE destination does. Every SFTP destination without append is affected, with no change to the channel. Turn **Use Temp File** off on one whose server allows uploads but no renames, allows overwriting but no new files, or refuses names that start with a dot or end in `.tmp`, where each send now ends in an ERROR that points to the setting, and on one whose server takes each upload as a file the moment it closes (a mailbox, a transfer workflow), which would take the temporary name. A file that replaces another is a new one: its owner, permissions and access list are the server's defaults, and a name that is a link is replaced by the file instead of written through. Ask the partner before you upgrade; these are the destinations:

```sql
SELECT channel_id, name, properties->>'host' AS host, properties->>'remoteDirectory' AS directory FROM channel_connectors
WHERE connector_type = 'SFTP' AND COALESCE(properties->>'appendMode', 'false') <> 'true';
```

A FILE destination's temporary file has the same form of name; it was the file's name plus `.<uuid>.tmp`.

**A FILE source's `MOVE` no longer replaces a file of the same name** in the target folder; SFTP already failed on most servers. The file stays in the source folder, is delivered once, and is in the quarantine list with an ERROR in the log. A sender that uses the same name every day, such as `results.hl7`, needs another after-processing action, or something that clears the target folder.

**An SFTP source asks the server for each file's size and time (STAT) before it reads it**, after, and before it deletes or moves it. A server that answers the listing and refuses that gives an ERROR in the log for each file at each poll, and the files stay.

**A source that finds a file changed while its message was processed leaves it and reads it again.** Before, it deleted or moved the changed file unread. A file that grows by appending is delivered again whole, so set its minimum age longer than the sender's pauses.

**A stop of an SFTP source waits for a file it has downloaded** until that is processed and deleted, moved or quarantined, as a FILE source's does.

**An SFTP write that the server stops taking part-way, such as on a full disk, is an ERROR.** Before, the message read SENT and the file was cut short. If a partner's disk or quota ran full, files from that time may be incomplete although their messages read SENT.

## A DICOM Sender reads SENT only for a stored image (#410)

A DICOM Sender took a refused C-STORE, a rejected presentation context, an aborted association and a closed connection as sent, and a DICOM Listener in front of it deleted its file. Each is now an ERROR that names the status or the reason, and a destination with a queue retries it. Nothing in the database is rewritten: a message that reads SENT from before the upgrade is no proof that the archive has the image, so compare with the archive where that matters. Expect errors on channels whose archive has been refusing images unnoticed.

## Windows-1252 text is read the same on every Node (#391)

Some Node versions, 24.13.0 among them, decode Windows-1252 as Latin-1 without an error. On those, the bytes 0x80 to 0x9F (curly quotes, dashes, the euro sign) were stored as the control characters U+0080 to U+009F. That concerns Kafka and AMQP sources with `charset` `windows-1252`, HTTP sources with `bodyCharset` `windows-1252`, and HTTP bodies that declare Windows-1252, ISO-8859-1 or US-ASCII. The server now decodes Windows-1252 itself, so nothing needs to be changed (D-351). DICOM text under `ISO_IR 100` and a few rarer charsets that an HTTP sender can declare still depend on the Node version (#427).

To see whether the Node you run the server with was affected, run this with it. `false` means that it was:

```bash
node -p "new TextDecoder('windows-1252').decode(Uint8Array.of(0x80)).charCodeAt(0) === 0x20ac"
```

Messages stored that way stay as they are. Their text has characters from U+0080 to U+009F, which real text does not use, and nothing is lost: each is the byte of that number, to be read as Windows-1252. Where partners got such text, correct it with them: sending the messages again can duplicate them there.

## A destination does not send text its charset cannot hold (#415)

A File or TCP/MLLP destination with the charset `latin1` or `ascii` wrote another character in place of one the charset does not have, and the message read SENT. In `latin1` a curly quote became U+0019, and `č` became a carriage return, which cut the HL7 segment in two. Such a message is now an ERROR that names the character (D-358). `ascii` refuses everything above U+007F, which it used to write as ISO-8859-1, and `utf-8` half of a surrogate pair (text cut through an emoji). Expect errors on channels that did this unnoticed: set the destination's charset to one the partner reads that has the characters (`utf-8`) and deploy again. Replacing the characters in a transformer helps the messages after that, not one already on a queue, which is sent as it is stored; with no retry limit and `rotateQueue` off, the queue waits behind it. An `ascii` destination whose partner reads ISO-8859-1 needs `latin1`.

The HTTP and FHIR destinations and `httpFetch` now read an answer in the charset it declares, where they read every answer as UTF-8. A script that worked around that must stop. A server that declares ISO-8859-1 and sends UTF-8 was read right by accident, and is now read as it declares. `httpFetch`, and an HTTP destination with certificates, no longer keep a byte order mark at the start of an answer, so a script that cut it off must stop too.

## A JavaScript source sends every item of an array (#415)

A JavaScript source dropped the items of a returned array that were not text, without a word, and sent a single object as the text `[object Object]`. Items that are numbers, objects or arrays are now messages of their own, and an object is sent as JSON, so a channel whose script returns such items sends messages after the upgrade that it did not send before: look for polling scripts that return rows (`dbQuery`) or parsed messages in an array. Items that hold no message are skipped with a warning in the log, as [JAVASCRIPT: what it does](../user/connector-reference.md#javascript-what-it-does) lists. A single object without data, which was sent as `[object Object]` too, is one of them.

## DICOM log lines hold no UID (#321)

A DICOM connector's log lines about one file give `directory` and `file` (a hash of the file name) where they had `filePath`, and the message or association id ([how to find the file](../user/connector-reference.md#dicom-security), D-386). A failed file operation is logged by its call and code, and by its path if that is a configured directory (`errMsg: "rename failed: EBUSY"`, `"mkdir failed: EACCES /data/moved"`), where the text quoted every path and some lines had `code`. The warnings of the DICOM library, which can quote a dataset, are not printed any more. The ERROR texts of a DICOM Sender name the image the same way: `DICOM file 2b7b59d38673 cannot be read: open failed: ENOENT`. Content that is no absolute path, such as the list of paths of a Listener in `PER_ASSOCIATION` mode, gets `The message content is not the absolute path of a DICOM file`. On Windows, a stored file on a drive that is not there is logged and raises an alert when its post-action runs, where it was taken for a file already gone. Change log queries and the regex filters of alerts that look for the old texts. **Lines and messages written before the upgrade still hold the paths**, so keep or delete old logs accordingly.

## A DICOM Listener answers once the message is safe (#410)

A DICOM Listener answered success before the message was stored. In `PER_FILE` mode it now answers when the message is in the database, and a sender gets a C-STORE failure while the database is down. In `PER_ASSOCIATION` mode it keeps a list of answered files under `.galvanigraph-pending` in the storage directory until the message is stored ([DICOM](../user/connector-reference.md#dicom), D-353): include that folder in the backup of the storage directory, and let nothing clean it up. An association that was aborted now gives a message of the images it answered, where it gave none; one that stored nothing (a C-ECHO) gives none, where it gave a message with an empty list. `associationId` in the source map is now unique (`assoc-<uuid>`), where it started again at `assoc-1` with each start. Files that were left in a storage directory without a message before the upgrade are not picked up.

## DICOM images pass byte for byte (#410)

The DICOM Listener and Sender read and rewrote every dataset, which dropped private attributes and tags the library does not know and rewrote numbers as text (`1.50` became `1.5`). The Listener now stores the dataset as it came, and the Sender sends the stored bytes ([DICOM](../user/connector-reference.md#dicom), D-354). Images received before the upgrade stay as they were stored. An instance without a SOP Class UID or SOP Instance UID in its dataset is now refused, where it was stored under a made-up UID.

An image in a transfer syntax the archive does not take is now an ERROR that names it. A compressed one never went out uncompressed (it was not sent, and read SENT); one in explicit VR big endian or in implicit VR was rewritten in the archive's, with that loss, and no longer is.

## A DICOM Listener accepts every standard storage class, and its start can fail (#410)

A DICOM Listener accepted 59 storage SOP classes, so RT structure sets, plans and doses, segmentations, presentation states, key object selections and ECGs among others were rejected, as were JPEG Extended and JPEG Lossless. It now accepts every standard one ([DICOM](../user/connector-reference.md#dicom), D-355): check the filters of channels that relied on the rejection. A Listener whose port is in use now fails to start, where it read started and received nothing. Look for such channels after the upgrade.

## Channels imported from Mirth: Message Builder steps and retry counts (#418)

An import before this version dropped the content of a Mirth Message Builder step, and the engine skipped the empty step, so messages went on without what the step set. A Message Builder step now runs from its fields and never from a script, and an enabled one without a target field fails the deploy (`Transformer step 2 (Message Builder) has no field to set`), at a restart too, which reports the channel as one that failed to redeploy. Before upgrading, open the transformers of channels imported from Mirth, and of any other with a Message Builder step, fill in the step's fields, or make it a JavaScript step if it has a script, or disable it if the message is right without it, and redeploy the channel; or import the channel again, which brings the steps ([Mirth migration](../user/capabilities.md)): a restart deploys what was last deployed, not what was saved.

Such an import also kept Mirth's retry count, which in Mirth is the attempts before a message is queued. Here it ends the queue: a message that fails that many retries goes to ERROR (D-230). Set the retry count of a queued destination to 0, and redeploy, where the message must be retried until it is delivered, as Mirth does with one it could not send. With 0 the queue also sends a message again that the partner refuses (a negative acknowledgement), which ends it in Mirth, and the messages behind it wait unless "Skip Past a Failed Message" is on. A new import does this and says so.

A new import can also hold a channel disabled, or refuse to overwrite an enabled one, where it only warned or said nothing before: see the migration table in [capabilities.md](../user/capabilities.md).

## "On receipt" answers before the channel works on the message (#718)

The sender no longer waits for the pipeline, messages run one at a time, and a storage mode that keeps no message (METADATA, DISABLED) is refused at deploy (D-501). Set another response mode for a channel that needs one of these.

## Queued sends take as long as direct ones, and preprocessors run first (#416)

- A send from a queue, or after a restart, ended at 30 seconds whatever the destination's timeout. It now has what a direct send has: the destination's own timeout, above 5 minutes too, and 5 minutes for one without a timeout setting (D-359, D-492). A partner that does not answer holds its queue for that long at each attempt, and an MLLP destination waits for a connection and then for the answer, so look at timeouts that were set high. A stop or a redeploy waits for the queued send in flight, which can be minutes, and the channel shows started until then, with its source stopped, and refuses messages from the API (409) and from `routeMessage`; the bundled nginx answers the request with 504 after one, and the stop goes on. Halt the channel to end the send. Resend is refused for a destination that is being sent to.
- A message that a server stop interrupted before it was routed, and whose raw content is not stored, stayed RECEIVED for good. Each channel's first start after the upgrade marks its own ERROR, with one alert per channel and an error in the log for each, and the data pruner then deletes them like any finished message. Nothing was stored that could have been run again. To look at them first, with the server stopped: `SELECT m.channel_id, m.id, m.received_at FROM messages m JOIN connector_messages s ON s.channel_id = m.channel_id AND s.message_id = m.id AND s.meta_data_id = 0 WHERE NOT m.processed AND (s.status = 'RECEIVED' OR s.status = 'TRANSFORMED' AND NOT EXISTS (SELECT 1 FROM connector_messages d WHERE d.channel_id = m.channel_id AND d.message_id = m.id AND d.meta_data_id > 0)) AND NOT EXISTS (SELECT 1 FROM message_content c WHERE c.channel_id = m.channel_id AND c.message_id = m.id AND c.meta_data_id = 0 AND c.content_type = 1);`
- The global and the channel preprocessor now run on a message that its data type cannot read, so they can repair it. It was refused before they ran. One that ends in ERROR as before has now been through them: check what your preprocessors do beside changing the message (a `dbQuery`, a `routeMessage`, a counter), and that they take `msg` as text ([scripting](../user/scripting-api.md#what-a-script-returns)). The sender of a message that is not repaired gets the same error as before.
- A server that stops undeploys its channels at once instead of one after another, so undeploy scripts of different channels can run at the same time.

## Updates keep what the request leaves out (#400)

`PUT` on a channel, an alert or a setting put each field the request left out back to its default, without a word. What is left out now stays as it is (D-360). The web UI sends every field, so this concerns scripts that call the API. Check what such a script saved:

- A channel: `enabled`, `description` and `responseMode`; with `properties` in the request, all of them, such as `encryptData` (off), `messageStorageMode` (`DEVELOPMENT`) and `pruningEnabled` (off); with `scripts`, the scripts that were left out (emptied); with `destinations`, `filters` or `transformers`, what was left out of each, such as the queue settings and the `enabled` of a rule or step (on). **History** in the channel editor compares one save with another, but has nothing from before a channel's first save. This lists the channels that are not encrypted at rest:

  ```sql
  SELECT name FROM channels WHERE deleted_at IS NULL AND NOT encrypt_data;
  ```

- An alert: without its `actions` it told nobody, without its `channelIds` it watched every channel, and without `enabled` it was switched on. Its description, its templates and its limits (`reAlertIntervalMs`, `maxAlerts`) were cleared. This lists the alerts without an action:

  ```sql
  SELECT name FROM alerts a WHERE NOT EXISTS (SELECT 1 FROM alert_actions x WHERE x.alert_id = a.id);
  ```

- A setting: without its `type` it became a `string`, without its `category` it moved to `general`, and without its `description` it lost that. A password whose key is not named like a secret was then shown to whoever may read settings. This lists the settings saved without a type and a description:

  ```sql
  SELECT key FROM system_settings WHERE type = 'string' AND description IS NULL;
  ```

A script that counted on the defaults must send them. These now get a 400:

- `PUT /api/v1/channels/:id` with a filter, transformer, rule, step or metadata column that is not whole ([Change a channel](api-automation.md#change-a-channel)).
- `PUT /api/v1/settings/:key` and `/settings/bulk` without the `value`, or with the mask a read shows for a password, which was stored in place of the password.
- `PUT /api/v1/alerts/:id` with a `CHANNEL_ERROR` trigger without its `regex` (null for none), or a `NO_MESSAGES` trigger without its `activeHours` (null for always, #338).

A script saved on a channel that was imported without that script is now stored. Before, the save was answered as done and the script was lost, in the editor too. Look at the Scripts tab of channels you imported from Mirth (the importer leaves out scripts that are Mirth's defaults) or from a file without all four scripts.

## Test Connection checks the settings as a deploy does (#133)

Test Connection refuses whatever a deploy would refuse of a connector, with the deploy's text, before it connects ([what it tests](../user/connector-reference.md#test-connection), D-380). A script that calls `POST /connectors/test` with only part of a connector's settings gets 400 and has to send them all. References to the configuration map are filled, for someone who holds `config_map:read` or `channels:write` on the channel, and the read is recorded; anyone else gets 403 for settings that hold one. The test of a TCP/MLLP, HTTP or DICOM source checks the settings and connects to nothing; before, it failed unless the source was bound to an address of its own or took certificates. A redirect fails the test of an HTTPS destination too.

## Changed alerts are in force at once (#417)

An alert you create, change, enable, disable or delete used to reach a running channel only when the channel was deployed again, so a channel could go on with alerts that the Alerts page no longer showed. Every change is now in force as soon as it is saved (D-376). An alert that changed starts its repeat interval and its maximum count again. A channel also takes every enabled alert; only the first 1,000 by name, disabled ones included, were looked at before.

Turning an alert on or off now raises its revision, as it does for a channel (#653). A client that calls `PATCH /alerts/:id/enabled` and then `PUT /alerts/:id` has to send the revision from the first answer, or it gets 409.

## What scripts log is stored with the message (#164)

What a channel script writes with `logger` was dropped. It is now stored with the message it ran for and shown in the message browser, as content of the message (D-387): a channel that stores no content stores none of it. Look at scripts that log on every message, imported ones among them: what they write is stored from the upgrade on, at most 200 lines for each script run, and each run that logs costs two more statements. Remove what nobody reads. The server log has none of it unless an administrator turns on **Log what channel scripts write**. That appears on the Settings page once the seed has run; with `SEED_ON_START=false`, add it with `PUT /api/v1/settings/logging.script_output`.

## Expired collection records are no longer found, and are deleted daily (#417)

A collection record's expiry was stored and shown, and nothing asked about it: a script's `find` returned an expired record like any other. From this version on it does not match, and a script's `update` of it answers `null` unless it gives the record a new life (D-377). **It is deleted when the upgraded server starts**, and from then on every 24 hours, also with the data pruner off (D-499). The event `EXPIRED_RECORDS_DELETED` has how many were deleted of which collection. **Look at your collections before upgrading**, because afterwards the expired records are gone, and a channel may rely on records whose life was over without anyone noticing:

- A record keeps the expiry it was stored with. After a longer default TTL, or none, was set on the collection, its older records still expire when they first would have. The records page used to say "Records never expire" for such a collection.
- A script's `update` does not renew a record's life. A record that a channel updates every day still expires when it was first to.
- `{ ttlSeconds: 0 }` now means that a record is never found, and a misspelled option (`ttl`, `expiresAt`) takes the collection's default.
- With `latest`, an older record that lives longer is found where the newer one has expired. This is so in a collection whose records have different lives, for example one whose default was set late: the older records never expire and the newer ones do.
- A reprocessed message that finds its record today may not find it after the upgrade.

This lists, for each collection that has records, its id, its current default, how many records have no expiry, how many have expired and how many will, with the first and last expiry:

```sql
SELECT c.id, c.name, c.default_ttl_seconds,
       count(*) FILTER (WHERE r.expire_at IS NULL) AS never,
       count(*) FILTER (WHERE r.expire_at <= now()) AS expired,
       count(*) FILTER (WHERE r.expire_at > now()) AS to_expire,
       min(r.expire_at) AS first_expiry, max(r.expire_at) AS last_expiry
FROM collections c JOIN collection_records r ON r.collection_id = c.id
GROUP BY c.id ORDER BY c.name;
```

To keep expired records found, give them a new life. No older record of a key may outlive a newer one, or `latest` returns the older one: so give a new life to every record of the collection that expires sooner, not to the expired ones alone, and one that is no longer than the collection's default TTL (make the default longer first). Take a database backup first: a JSON server backup has no collections in it.

```sql
UPDATE collection_records SET expire_at = now() + interval '30 days'
WHERE collection_id = '<id>' AND expire_at < now() + interval '30 days';
```

The same goes for a single record that you give a new life on the records page. Records that scripts stored with a life of their own need a look each. Set an expiry to `NULL` (never) only for all of a collection's records together, after clearing its default TTL; they and the PHI in them are then kept until someone deletes them.

## A source that cannot receive raises an alert (#417)

A source that cannot poll, or has lost its partner, used to be in the server log only. It now raises a `SOURCE_CONNECTOR` alert, once for an outage and again each hour while it lasts ([connector reference](../user/connector-reference.md#every-source)). Alerts that match it (`Any` or `Source connector`) start to send for sources that are failing already, so expect some after the upgrade: correct those sources, or stop channels nobody uses.

## Database values, timeouts and marked rows (#411)

**PostgreSQL values change in messages** from a DATABASE source, in the response of a DATABASE destination that returns rows, and in what `dbQuery` returns ([DATABASE](../user/connector-reference.md#database), D-365). Nothing stored is rewritten. Check the scripts and destinations that read these columns before you upgrade:

| Column | Before | Now |
|---|---|---|
| `date` | midnight in the server's time zone, as UTC: `2026-01-15T08:00:00.000Z` for a server in Los Angeles, the day before for one in Tokyo | `2026-01-15` |
| `timestamp` | shifted from the server's time zone into UTC and cut to milliseconds: `2026-01-15T08:30:00.123Z` | `2026-01-15T00:30:00.123456`, as the database has it. With a server in UTC, as the Docker image is, only the `Z` goes and digits after the third come |
| `timestamptz` | `2026-01-15T08:30:00.123Z` | the same, with the digits after the third: `2026-01-15T08:30:00.123456Z`. A value without any is as before |
| `numeric[]` | numbers, with digits lost | text, as a `numeric` was and is |
| a number in `json` or `jsonb` | a number, with digits lost where JavaScript cannot hold it | text where JavaScript cannot hold it; every other number as before |
| `NaN`, `Infinity` in a `real`, `double precision`, `point` or `circle`, `infinity` in a date or an interval | `null` (an interval: `{}`, a coordinate: `null`) | the database's text |
| a date, time or interval from a database whose `DateStyle` or `IntervalStyle` is not the default | `null` or `{}` | the database's text |

Arrays of these hold the same. `rowData` in the source map held Date objects while a message was processed and holds the text above. A script that calls `new Date(...)` on a `timestamp` now reads it in the server's time zone, as the database has it, where it read a UTC time. A script that cuts the `Z` off by position, or compares such a value with one stored before the upgrade, needs a look. An `updateQuery` that finds its row by a time now finds one with microseconds, where it found none.

**A row whose `updateQuery` fails is no longer sent at every poll**: each poll tries the update again instead ([limits](../user/connector-reference.md#database-limits)). If a channel has been sending the same rows for a while, its log has `Database mark-as-processed UPDATE failed`; correct the query or the rights it needs.

**A DATABASE source's `FOR SHARE` is sent as `FOR UPDATE`** when the source has an update mode, so two sources no longer take the same row. That includes a `FOR SHARE` inside a `WITH` query or a subquery in `FROM`; the query around it gets the lock as well, which PostgreSQL refuses on an aggregate, so such a channel logs an ERROR at each poll. `FOR SHARE OF r` becomes `FOR UPDATE OF r`: name the table whose rows the source takes. The database user needs the right to update the table, as it did for PostgreSQL's `FOR SHARE`. A comment at the end of the query, which hid the lock, is left off.

**MySQL statements are stopped on the server** when they take more than 25 seconds, with `KILL QUERY` on a second connection of the same user: leave that user one connection more than the channels use when it has a limit (`max_user_connections`). Before, an INSERT, UPDATE or DELETE failed at 30 seconds and could take effect later, so a queue's retry wrote it twice; rows written twice before the upgrade stay. An error that ends in `may still take effect` means that the server never answered. A PostgreSQL statement still has 30 seconds, and its error now says `canceling statement due to statement timeout`, where it usually said `Query read timeout`.

**A stop of a DATABASE source waits for the row being processed** and takes no more rows. Before, a PostgreSQL source sent the rest of the poll first, and a MySQL source closed its connection and sent the row again at the next start.

**`${patient-id}`, `${a.b}` and `${ name }` are parameters** in a query, where they were sent to the database as written, which refused them. Each is one key, not a path.

**MariaDB**: a connection set `max_execution_time`, which MariaDB does not document, so it should have failed. The connector now sets MariaDB's `max_statement_time` when the server does not know the other. This was written from MariaDB's documentation and has not been tested on a MariaDB server.

## A stop finishes what a source took (#413)

- A JavaScript source's stop, pause or redeploy waits for the script under way and for every message it returned, where the rest of an array was sent after the stop had ended and failed at the stopped destinations. It can take as long as those messages take; a halt ends it and keeps the rest for the next start, which a redeploy or a restart before that loses ([JavaScript](../user/connector-reference.md#javascript), D-371).
- A Kafka or AMQP source's stop, pause or redeploy waits for the message in hand without a limit, where it gave up after 30 seconds, and the broker delivered the message again. After a halt a message that was recorded is committed or acked when it has ended; it was delivered again ([Kafka](../user/connector-reference.md#kafka), [AMQP](../user/connector-reference.md#amqp), D-384). A message that a halt cut short now stays in ERROR where the channel keeps its content (AMQP also dead-letters it, or drops it where the queue has no dead-letter exchange), so reprocess it; it used to come again at the next start. An AMQP source's stop could also deliver its last message again, because the close of the connection overtook the ack.
- The Email post-action `DELETE` failed at every poll on every server; the emails stayed in the folder, unread, flagged deleted and marked `$GalvaniGraphDispatched`. It now deletes what it records from the upgrade on. Those from before are left, with one warning that counts them: they were dispatched, but their messages may have been pruned since, so check before you delete them, or have your mail client expunge the folder. On a server without UIDPLUS, `DELETE` still fails, and so does `MOVE` on one that has neither MOVE nor UIDPLUS, where it removed every email in the folder that was flagged deleted ([Email](../user/connector-reference.md#email), D-383).
- An Email source left an email whose message was recorded with an error unread, and dispatched it again at every restart or redeploy. It now sets the keyword `$GalvaniGraphError` on it, and while it carries that no channel that reads the folder dispatches it ([Email](../user/connector-reference.md#email), D-382). Such emails already in a folder are dispatched once more after the upgrade, as after any restart, and marked if they fail again. If you relied on a redeploy to try them again, reprocess their messages, or remove the keyword. Where a mailbox takes no keywords, as before. A stop, pause or redeploy takes no email after the one in hand, and waits for that however long it takes; a halt ends at once.

## Deleting a message that is still being processed (#403)

Before, a message could be deleted while the engine worked on it. What was stored for it after that (what was sent, the partner's answer, errors) stayed in the database, where neither the message browser nor the pruner found it, and a destination that was to be queued was not sent to, without a word. Such a delete is now refused with 409 until the message is done ([which messages](../user/connector-reference.md#every-destination), D-372), and a bulk delete deletes the others and lists the refused ones in `refusedIds`. A script that deletes messages through the API should expect that. Resend is refused for a destination whose queue is sending it.

**Rows left behind before the upgrade are deleted by the data pruner**, in the scheduled run or with **Run now** on the Pruner page. The schedule is off on a new install: if you do not use it, run it by hand after the upgrade. It reads every channel's message tables, also those of channels without pruning and of deleted channels, for at most 5 minutes in a scheduled run and 30 seconds in **Run now**, and the next run goes on from there; a restart of the server begins again. Run it until the event `DATA_PRUNER_RAN` has `leftoverRowsComplete: true`, more than a day after the upgrade: it leaves what is younger than a day for a later run. It deletes a row only if its message is not there, and looks only at messages from before the last day. A row of a message that still waits on a queue stays until the queue has sent it. The event records how many rows went (`leftoverRowsDeleted`), and the server log says which tables of which channels. To count them first:

```sql
SELECT c.channel_id, count(*) FROM message_content c
WHERE NOT EXISTS (SELECT 1 FROM messages m WHERE m.channel_id = c.channel_id AND m.id = c.message_id)
GROUP BY c.channel_id;
```

This reads the whole table, so run it at a quiet time. Start the server only on a database that is restored completely, as [Backup & restore](backup-restore.md#restore-with-pg_restore) says: rows of messages that are not restored yet look left behind.

## Process Batch on a source that hands over no text (#441)

A channel with `processBatch` on deployed although its source hands over content that is never an HL7 batch: a Database source (a JSON row), a DICOM source (a file's path), an Email source (the whole email, headers first), a File source with `binary` on, or an HTTP, Kafka or AMQP source whose charset is `base64`. No message of it was ever recorded, and a Database source with `updateMode` `ALWAYS` marked its rows anyway, so they were lost; an Email source left each email unread and raised an alert at every poll. Such a channel now fails to deploy (D-395), at a restart too, which reports it as a channel that failed to redeploy. Before upgrading, turn `processBatch` off on such a channel, or change its source, and redeploy it: a restart deploys what was last deployed, not what was saved. The editor has no field for `processBatch`, so turn it off through the API or by exporting, editing and importing the channel. A Mirth import holds such a channel disabled, with the reason in its description.

This lists them by their saved settings. A channel saved with `processBatch` off but not redeployed since still fails at the restart, so redeploy every channel it lists, and any you changed without redeploying:

```sql
SELECT id, name, source_connector_type FROM channels
WHERE deleted_at IS NULL AND (source_connector_properties->>'processBatch') = 'true'
  AND (source_connector_type IN ('DATABASE', 'DICOM', 'EMAIL')
    OR (source_connector_type = 'FILE' AND (source_connector_properties->>'binary') = 'true')
    OR (source_connector_type = 'HTTP' AND source_connector_properties->>'bodyCharset' = 'base64')
    OR (source_connector_type IN ('KAFKA', 'AMQP') AND source_connector_properties->>'charset' = 'base64'));
```

## Delimited columns keep their order (#372)

A Delimited row that a script changed was written back with its columns swapped or one short when column names were whole numbers (`2`, `1`) or `__proto__`. Columns are now written in the order they were read (D-378). Messages sent before stay as they were, so check them with the partner. Look at the channels with such names before the upgrade: a partner that reads the columns swapped must stop doing that, and a script that swaps them back, or gives such a row another order, must give the row as an array instead or stop. Such a script and the server have to change together: disable the channel before the upgrade, so that it stays down, change the script after it, and enable and deploy the channel.

A column name that a later column without a name has is refused when the channel deploys, for example `column2` as the only name, or `column9` as the second of two: a row wide enough to have that later column lost the earlier one when it was read. The refusal does not depend on how wide the rows are. Before the upgrade rename such a column, change what scripts call it, and redeploy the channel: a restart deploys what was last deployed, not what was saved, and one that is refused is reported as a channel that failed to redeploy.

This lists the saved column names of every Delimited channel:

```sql
SELECT c.id, c.name, t.inbound_properties->'delimited'->'columnNames' AS column_names
FROM channels c JOIN channel_transformers t ON t.channel_id = c.id AND t.connector_id IS NULL
WHERE c.inbound_data_type = 'DELIMITED' AND c.deleted_at IS NULL
  AND coalesce(t.inbound_properties->'delimited'->'columnNames', '[]') <> '[]';
```

## A database query that names a variable the message lacks is an error (#411)

A DATABASE destination wrote NULL for a `${name}` that the message did not have, and read SENT. It now sends nothing and ends in ERROR, which names the variable (D-485). A field that a message may lack needs a null from a script: `$c('middleName', msg.get('PID.5.3') || null)`.

## A refused redeploy keeps the channel running (#480)

A redeploy of a running channel used to check only its scripts before it stopped the running version. A destination setting the deploy refused, a configuration map reference that filled a setting with a value it refused, or Delimited or HL7 v2 settings that did not validate stopped and undeployed the channel, and then the redeploy failed. Now the redeploy checks all of these first, with the certificates from the store and each connector's own deploy check, answers with the refusal, and leaves the running channel as it was (D-397). A deploy script that fails and a port the new version cannot open are still found only after the stop, and the old version is not brought back (D-487). After a deploy script that failed, the channel is undeployed until someone deploys it again; a restart of the server runs the old version. After a port that could not be opened, it is deployed and stopped, with the new version. The answer says which, also when the old version could not be taken down and is left stopped.

A deploy or redeploy that is refused for something you can fix (a connector setting, a certificate that is not in the store, encryption without `CONTENT_ENCRYPTION_KEY`, a queue on a storage mode that keeps too little) now answers 400 with the reason, where it answered 500 without one.

When several things are wrong, the refusal can now name a different one first: the channel's own settings (encryption, queued destinations and storage, the response destination, batch processing, the data type settings) come before its connectors and scripts.

## An MLLP source in PASSTHROUGH answers a failed message with AE (#414)

An MLLP source whose `responseMode` is PASSTHROUGH answered a message recorded with an ERROR status with the response the pipeline picked, often the AA of a destination that worked while another failed, so the sender took it as delivered. It now answers AE, as AUTO_ACK does, unless the response is a partner's own refusal, which is passed through as before. A sender that resends on AE now sends such a message again, and the destinations that worked get it again, as for any channel that reports a failed destination (D-211).

## A Channel Writer reads what happened in the target channel (#414)

A CHANNEL destination that queues no longer sends a message again once the target has stored it with an error (an HL7 batch the target stored only in part is still sent again), which made a new message in the target for every retry and delivered it again to the target's destinations that worked. It ends ERROR at once. A failure that has gone away (a partner that was down, a lookup that timed out) used to be cleared by the next retry: reprocess the message in the target channel instead.

## A FHIR destination sends only a resource of its type, and fills `${name}` (#414)

A FHIR destination posted whatever the message held to `<baseUrl>/<resourceType>`, and read SENT when the server took it: a resource of another type, or content that is no FHIR resource. Such a message is now an ERROR and is not sent, and a queue does not retry it (D-401). A channel whose server took that until now stops delivering it: set `resourceType` to the type the transformer builds, or give the channel one FHIR destination per type and a filter on each. A `resourceType` that is an operation, such as `$process-message`, still takes any resource. `baseUrl` and header values are now filled with the message's `${name}` variables; a setting that holds `${...}` as text, filled by nothing until now, is sent with the value of a variable of that name if the message has one. A base URL whose configuration reference does not resolve (a mistyped `${FHIR_BASE}`) used to fail the deploy and now deploys, as an HTTP destination's URL does; each message then fails. Check that the channel's messages arrive after the upgrade.

## A server stop no longer delivers a send to another channel twice (#401)

A CHANNEL destination waits for its target's pipeline, so a stop in between left a message open in each channel: the next start ran the target's and sent again, and the target delivered both. A send now finds the message the target recorded for it and reads what the target's response mode answers for that message (D-403, D-480). One that the target has not finished after 5 minutes is not sent again: the destination looks again from its queue, or ends in ERROR without one (D-506). This works for sends made after the upgrade: a message left open by a stop before it is sent again once, as before. Give each channel that sends to another a dependency on it, so the target starts first. A target channel whose storage mode keeps raw content (Development, Production or Raw) now keeps the source map of a message it receives from a Channel Writer as well: one small row (channel and message ids, no message content) for each message.

## A DATABASE source warns when its lock may hold nothing (#445)

A DATABASE source with update mode `ALWAYS` or `ON_SUCCESS` now logs a WARN at deploy when its query, as the poll sends it, may claim none of the rows it returns: a `WITH` query or, on MySQL, a subquery in `FROM` without a `FOR UPDATE SKIP LOCKED` of its own, a query whose only lock is in a subquery of a condition, or `UNION`, `INTERSECT` or `EXCEPT`. Two sources (or two servers) on the same table can then take the same row, as they could before. The channel deploys all the same (D-400). A `FOR SHARE` in a subquery after `> ALL (` or `IS DISTINCT FROM (` was taken for the query's own and made `FOR UPDATE`, so the query's rows were not claimed; it is now left as written and the query gets `FOR UPDATE SKIP LOCKED`. Look for `may hold none of the rows` in the server log after the upgrade, and give the query that reads the rows a lock of its own ([DATABASE limits](../user/connector-reference.md#database-limits)).

## An email refused for some recipients reads ERROR (#414)

An SMTP destination read SENT when the mail server refused some of the recipients and took the others, and said only how many. It now reads ERROR and raises its alert, the response names the recipients accepted and refused, and the message is not sent again by a queue, which would mail the others twice (D-398). An address that a mail server has always refused, for a recipient nobody noticed was gone, now makes every such message an error: remove it from the destination's settings.

## A DICOM Listener has a largest image

A DICOM Listener now takes images of at most `maxInstanceBytes`, 2 GB unless you set it; every channel gets that default without a change. A larger image is refused with C-STORE status 0xA700 (out of resources), the log says so, and the other images of its association are taken (D-407). An image takes up to about four times its size in memory while it is read, so set the limit lower on a server that has less than that for the modalities that send at once ([DICOM limits](../user/connector-reference.md#dicom-limits)). Raise it only for images that no DICOM Sender has to send on: it cannot read a file of 2 GiB or more.

A sender that sends more than 1 MiB in one PDU, or in commands and requests that are no image, has its connection closed, with `More than 1048576 bytes came in one PDU` in the log. The listener tells every sender that a PDU may be 262,144 bytes, also one that says it has no maximum itself, which was told 0 (no maximum) before. A sender that does not wait for the answer to one image before it sends the next is read more slowly: one image at a time.

## A PostgreSQL connection that its server ends

A DATABASE connector or data source on PostgreSQL logs `The database ended a connection` as a warning, with the host and the database, when the server ends a connection that no query is running on, and opens another for the next query. A restart or a failover of a partner's database no longer needs a restart here.

## HTTP metrics label requests by route only (D-406)

In `http_requests_total` and `http_request_duration_seconds`, a request that was answered before it reached a route now has the `route` label `unmatched`: an unknown path, a file of `/api-docs`, and anything refused earlier, such as no valid sign-in (401), a rate limit (429) or a database that cannot be reached to check the sign-in (503). Before, the label was the path that was asked for, with each UUID as `:id`. So a panel or alert on a named route, such as `/api/v1/channels`, no longer counts those refusals: add `route="unmatched"` with the status code. With `LOG_LEVEL` at `info` or `debug`, the request log has the paths.

Two labels of real routes change too. A list or create route loses the slash at its end (`/api/v1/channels/` is now `/api/v1/channels`), which is how the refusal audit already writes it, and the part a router is mounted at is always in lower case.

## An EMAIL source reads one email at a time

An EMAIL source now lists the unread emails and then reads each by itself, so that one the mail server cannot hand over costs only itself: it stays unread, the log has `Emails could not be read` with its UID, the source shows as failing until it is read or gone, and later polls try it again after all others ([EMAIL](../user/connector-reference.md#email-what-it-does)). A folder with more emails than can be downloaded in 30 seconds no longer fails the poll.

`subject`, `from`, `to` and `date` in the source map are read from the email's header and no longer from what the mail server makes of it. They are the same for an ordinary email. They can differ for one that has a field twice, where servers differ among themselves and the first now counts, for an address without a domain (`From: root`), which is now empty where it had a domain made up by the server, and for a subject in 8-bit text that is not UTF-8, which is now readable. If a `subjectFilter` or a script relies on one of these, check it.

## An MLLP source over TLS gives a sender 30 seconds for the handshake

A TCP_MLLP source with `tls` now closes a connection whose TLS handshake is not finished after 30 seconds. It logs that, and a handshake that fails, as the warning `MLLP TLS handshake failed; connection closed` with the sender's address, so a sender set to plain MLLP by mistake now shows in the log. A sender that leaves before the handshake is finished is not logged: a port check does that, and so can a sender that does not trust the source's certificate.

## Channels imported from Mirth: check their sign-in and TLS (D-408)

The Mirth importer now reads what a connector keeps in its plugin settings. An HTTP Listener's Basic sign-in is carried over when it is one login, in ASCII characters and without a `${...}` or `$name` reference. Any other sign-in, and the settings of any other plugin, such as TLS from an extension, are named in the preview and the channel is imported disabled, with the reason in its description. A destination that is disabled gets the warning only.

An import before this release left all of these settings out and said nothing. **A channel imported earlier whose listener had a sign-in in Mirth takes requests without one here until you set it.** Check the channels you imported from Mirth, those that run first:

- HTTP Listener with a sign-in in Mirth: set `auth` on its source through the API (see the connector reference; the editor has no field for it), or limit who can reach its port. Then deploy the channel again: a restart alone brings back what was deployed.
- Listener or sender with TLS in Mirth: set TLS on its connector here and deploy it again. For TCP/MLLP that is `tls` through the API; the editor has no field for it.

Do not import the export again over a channel you have edited since: OVERWRITE replaces the whole channel, scripts and destinations included, with what the export holds.

## A FHIR update goes only to the resource's own id

A FHIR destination with `method` PUT takes the id for the address from the resource itself. In XML that is the `id` element directly under the root. A resource whose own `id` comes after a contained resource's now goes to its own address, and one that has none of its own is an ERROR and is not sent, a Bundle included. If a channel sends such XML, check on the server for updates that an earlier version stored under a contained resource's id. An id of `.` or `..` is refused, as an id outside the FHIR id rules is. A PUT without a usable id is an ERROR that a queue does not retry, where a queue tried it again before ([FHIR](../user/connector-reference.md#fhir-what-it-does)). If a channel has such messages waiting in its queue, they end in ERROR after the upgrade; correct the transformer and reprocess them.

## Moving a data source needs its password again (D-409)

An update of a data source that changes its database type, host, port, database, user or TLS setting is refused (400) unless it gives the password too, and nothing is changed. The dialog asks for the password when one of these changes. A script that calls `PUT /datasources/:id` with such a change must send `password`. Other changes keep the stored password as before.

## Every failed sign-in gets the same answer, and long passwords count in full (D-417)

`POST /api/v1/auth/login` now answers every refused sign-in 401 `INVALID_CREDENTIALS`, with a message that says the username or password is wrong or the account is locked or disabled.

- A client that looked for 429 `ACCOUNT_LOCKED` or 403 `ACCOUNT_DEACTIVATED` from this route no longer gets them. 429 now means only the limit per client address.
- Someone whose account is locked is no longer told so, or for how long. An administrator finds the reason of each refusal in the audit log (`USER_LOGIN_FAILED`; for a lock `invalid_password_locked` and then `account_locked`), and can use Unlock on the Users page at any time. That page shows whether an account is disabled, not whether it is locked.
- When the server cannot check the sign-in, because of the database for example, the route answers 503 instead of 401. It still counts as a failed attempt of the client address.

Every character of a password now counts. bcrypt reads 72 bytes (72 characters, fewer with accents or symbols outside ASCII), so a password of 72 bytes or more was checked by its first 72. Every existing password keeps working as it did. People with a password that long should set it again, under Change Password; it can be the same one. The server cannot tell who they are. After a downgrade, a password of 72 bytes or more set on the new version does not work, and another admin has to reset it: before a downgrade, make sure that one admin has a shorter one.

## Wrong current passwords count towards the account lock (D-415)

Five wrong passwords lock an account for 15 minutes. A wrong current password when users change their own now counts as one, and while the account is locked the change is refused too (423). Each refusal is recorded in the audit log as `PASSWORD_CHANGE_FAILED`, with its reason: a new action for anything that reads or alerts on the audit log.

A password reset or a disable now also covers a sign-in, a token refresh and a change of one's own password that were under way when it was saved. The last is answered 409, and the password the admin set stays.

## Signing out ends the session on the server (D-414)

Logout in the console now ends the session on the server and waits for it. When the server cannot end it, the console says so and stays signed in. A sign-out also signs out the browser's other open tabs.

- Sessions started before the upgrade last until they expire, unless they are signed out of after it. To start clean, end them all once after the upgrade with `DELETE FROM sessions;`. Everyone signs in again.
- A client of `POST /api/v1/auth/logout` now gets 503 when the session could not be ended (try again), 401 when the token's session was already gone, and 403 with an API key, which has no session. Before, these answered 200.

## Editing a collection record answers with its id (D-410)

`PUT /collections/:id/records/:recordId` answers with `{ "id": "...", "revision": 4 }` instead of the whole record. A client that used the rest of the answer reads the record with `GET /collections/:id/records`, which needs `collections:read`, is recorded in the audit log and counts toward an API key's daily rows. That route has no filter by id: find the record by one of its indexed fields. The web page and channel scripts work as before.

## The reason a message could not be read quotes nothing of it (D-411)

When a message cannot be read as its channel's data type, the stored error and the alert name the fault and, where the parser gives one, its position. They no longer hold text from the message. Look at the message itself to see what is wrong. An alert or a script that matches the old wording needs changing:

- JSON: `Unexpected token ...` is now `Invalid JSON: unexpected character`, with no position. A message nested too deeply is `Invalid JSON: nested too deeply`. The other usual JSON errors keep their text and position.
- XML: a tag that is not closed is `Invalid XML: a tag is not closed at position N`. The limits on entities and nesting, and comments, CDATA and other parts that are not closed, are still named. Any other XML error is `Invalid XML: cannot be read as XML`. The position counts a line end as one character, also where the message has two.
- HL7 v2: the error for bad encoding characters in MSH-2 no longer shows them.

Errors stored before the upgrade keep their text until the message is pruned, and alert emails and log lines already written keep theirs.

## A FHIR destination's errors quote nothing of the message (D-416)

The error a FHIR destination stores and alerts with no longer holds text from the message. An alert or a script that matches the old wording needs changing:

- A resource of another type is `The message is a FHIR resource of another type than <the type set>, which this destination sends, so nothing was sent`, without the type the message has. Open the message to see it.
- A redirect still names the target, with `{id}` in place of the resource's id in its path and query. A short id can stand in other places of the path too, and is replaced there as well.
- An error status has its standard text, such as `FHIR 422: Unprocessable Entity`, and not the words the server put beside it. What the server says about the error is in the stored response.

Errors stored before the upgrade keep their text until the message is pruned.

## A MySQL connection without TLS needs TLS or the server's public key (#538)

A DATABASE connector on MySQL 8 without `tls` used to ask the server for its public key when the server wanted the password encrypted, which it does for a user's first login after it restarts. Anyone on the network in between could answer with a key of their own and read the password, so the connector no longer asks (D-418). **Such a channel goes on working after the upgrade and then fails after the partner's MySQL restarts**, or at once if that server has not seen the user log in since it started. The error starts with `MySQL wants the password encrypted for this login`.

Before you upgrade, look for DATABASE connectors with `vendor` `mysql` and `tls` off. Turn on `tls` (the certificate of the server must then [be for `host`](#a-mysql-connection-over-tls-checks-the-host-name-in-the-certificate-d-424)), or set the new `serverPublicKey` (in the editor, **Server public key**) to the server's key, and deploy the channel again ([DATABASE security](../user/connector-reference.md#database-security)). A user with `sha256_password` needs one of them at every login. A user with `mysql_native_password` is not affected.

## Importing a channel that was deleted brings it back (#489)

Importing a channel, or restoring a backup, whose ID a deleted channel had failed with a database error for that channel. Now Skip, Overwrite and a restore bring the deleted channel back under its ID, with its kept messages and the file's settings, and Create new makes a new channel ([details](api-automation.md#a-channel-that-was-deleted)). It comes back undeployed. The result of the import says how many of its messages are not delivered yet. Once you deploy and start it, it goes on with those its destinations can still take, however old they are.

The answer of `POST /channels/import` has a new field `notices`, and the event `CHANNEL_UNDELETED` is new on the Events page.

## Channels imported from Mirth: settings an import left out without a word (D-421)

The Mirth importer now carries or names more of a connector's settings, and imports a channel disabled where running without one would change a message. An import before this release left them out and said nothing. To see what it left out of the channels you run, preview their Mirth export again (`POST /api/v1/channels/import/mirth` with `dryRun`): that changes nothing here, and it names each setting. Do not import the export again over a channel you have edited since.

Look first for:

- an HTTP Sender with its headers or parameters from a map variable, a multipart form, gzip content, or a charset other than UTF-8;
- an HTTP Listener that gave its channel XML of the request, or whose answer status Mirth's template engine works out from more than a variable: here it answers 200 to every message it takes;
- a TCP Listener that connects to the partner, or answers on a connection of its own, and a TCP Sender that waits for the partner to connect: here they do the opposite, and exchange nothing;
- a TCP Sender with a queue that takes any answer as delivered (**Validate Response** off, or a response data type other than HL7 v2.x): it is imported enabled with a warning, and here its queue sends a message again until it gets AA or CA, so check what the partner answers. The same goes for one that does not compare the control ID (**Validate Message Control Id** off, as in every channel older than Mirth 3.2);
- a Database Reader that hands over all rows of a poll as one message (**Aggregate Results**), an HL7 batch that a script splits, and a data type that strips XML namespaces or ends HL7 segments with something else than `\r`, with a transformer or without;
- a Channel Writer whose target reads variables from its source map (**Map Variables**), a queue that runs its filter and transformer again at each try, and a channel that Mirth stores with encrypted attachments or metadata columns: here those are stored as readable as the rest of the message, and DICOM images as plain files;
- a channel that removes only the content of filtered messages in Mirth (**Remove content on completion**, **Filtered only**): it was imported to remove the content of every completed message. Turn **Remove Content on Completion** off for it, and deploy it. What it removed is gone;
- a destination queue in an export of Mirth 3.0: it was imported without its queue, so a message that fails once is not tried again. Set the queue mode on the destination.

A new import also adds `charset=UTF-8` to the Content-Type of an HTTP Sender and of an HTTP Listener's answer, as Mirth does, and a TCP Sender or HTTP Sender waits for an answer as long as it did in Mirth (a TCP Sender's default is 5 seconds there, and 30 here).

## Channels imported from Mirth: check TLS and the schema of DATABASE connectors (D-426)

The Mirth importer now reads the options after the `?` of a Database Reader's or Writer's JDBC URL. One that asks for TLS turns TLS on, one that names a PostgreSQL schema, or another server or database, imports the channel disabled, and the preview names the others. An import before this release left them all out and said nothing, and channels already imported do not change. Check the DATABASE connectors of the channels you imported from Mirth, against their URL there:

- `sslmode`, `ssl`, `sslMode`, `useSSL`, `requireSSL` or `verifyServerCertificate` in the URL, unless its value turns TLS off (`disable`, `DISABLED`, `false`): turn on TLS for the connector (**Encrypt the connection (TLS)**). Mirth's PostgreSQL and MySQL drivers also use TLS when the server offers it and the URL says nothing, so turn it on for each of those databases on another machine, as an import now does (D-476). The connector refuses a certificate that Node does not trust, or that is for another host name than the one in **Host**; for one of a private CA, see [TLS and PHI](tls-and-phi.md#connectors-with-a-tls-switch-but-no-certificate-options);
- `currentSchema`, or `search_path` in `options`: write the schema before each table name in the SQL (`lab.orders`), or set it as the database user's default. Without it the connector uses the user's default schema;
- `dbname`, or for PostgreSQL also `host` or `port`: Mirth used that database or server, and the connector uses the one before the `?`. Correct it;
- any other option, such as `serverTimezone` or `sessionVariables`: check what it changes.

Then deploy the channel again: a restart alone brings back what was deployed.

## A message that could not be stored is in the log, with the reason (#441)

A File or SFTP source left a file whose message could not be stored in place and read it again at the next poll without a word, and a TCP/MLLP source answered AE without one. Each now logs an ERROR with the reason, at every poll and for every file, so new errors after the upgrade can be about files that have been waiting for a while, and an outage of the database logs one for each waiting file. A file that can never be stored (text with U+0000 on a channel that stores its content without encryption, database error 22021) logs it until you take it out.

"Failed to initialize message" and "Failed to create message" now go on with the reason, which for a database error is its code (the statement went with it until [#688](#the-text-of-a-failed-database-statement-is-shorter-688)). Wherever that error already went, the reason goes too: the log, the alerts for an HL7 batch and for a Kafka or AMQP source that stopped, the error stored with a message sent to another channel, and what `routeMessage` throws. The answer to someone who sends or reprocesses a message no longer carries it ([below](#a-sent-message-that-may-be-stored-is-answered-500-not-409-d-459-683)).

## A destination refuses content it cannot write as it is (D-419, #441)

A File destination with `binary` on wrote what it could decode when the message was not base64: HL7 text gave a file of a few wrong bytes, and the message read SENT. It is now an ERROR that says so, and nothing is written. If a channel starts to fail this way, its content is plain text: turn `binary` off, or have a transformer make the base64. On a destination whose queue has retry count 0, such a message holds those behind it until you do one of these or remove it from the queue.

A message in which a script left half of a character, by cutting text in the middle of an emoji, was sent by most destinations with U+FFFD (a question mark in a diamond) in its place, and read SENT. It is now an ERROR on every destination, nothing is sent, and no queue retries it. See "Every destination" in the [connector reference](../user/connector-reference.md) for how to cut text instead.

## An object that a JavaScript destination returns is stored as JSON (#441)

An object or an array that the script of a JAVASCRIPT destination returned was stored as the response `[object Object]`, or as its items with commas between them. It is now JSON. A response transformer, a later destination or a postprocessor that reads such a response gets the JSON, and so does the sender when the source answers with this destination's response.

## Compressed answers are decompressed for `httpFetch` and over `node:https` too (D-422, #441)

The answer to `httpFetch`, and to an HTTP destination with `scheme` HTTPS or a TLS setting (a certificate, or a server certificate that is not checked), was kept compressed when the server sent it so, as unreadable text with a warning in the log. It is now decompressed (gzip, deflate in the zlib format, and br), up to 10 MB for `httpFetch` and 50 MiB for a destination. A script that calls `httpFetch` gets an error when the decompressed answer is larger, where it got the unreadable text before.

## A DICOM Sender refuses an image whose UID is too long (D-423, #482)

An image whose SOP Instance UID or SOP Class UID has more than the 64 characters DICOM allows was sent under the first 64 of them, and could read SENT. It is now an ERROR that says which UID is too long, and nothing is sent. The message is not retried and does not hold its queue. Only broken software makes such UIDs, and the DICOM Listener already refuses an image with such a SOP Instance UID, so this is mostly about files from elsewhere: have the system that made one give it a valid UID. The same goes for a UID with other characters than digits and dots, which the Sender and the Listener now refuse as well (D-475, #565).

## A MySQL connection over TLS checks the host name in the certificate (D-424)

A DATABASE connector on MySQL or MariaDB with `tls` on now connects only when the server's certificate is for the `host` it is set to, as one on PostgreSQL already did. Test Connection does the same.

**A channel stops connecting when `host` is not in the certificate**: an address where the certificate has only names, a short name or an alias (CNAME) of the server, `localhost` for a tunnel to it, or a server that uses the certificate MySQL made for itself, which names no host. Its channel is deployed but does not start. The error contains `The certificate of the MySQL server is not for` and says what the certificate is for.

Before you upgrade, look for DATABASE connectors with `vendor` `mysql` and `tls` on, and check each server: `openssl s_client -starttls mysql -connect <host>:<port> -verify_hostname <host> </dev/null` prints `hostname mismatch` when the name is wrong (for an address use `-verify_ip`, and it prints `IP address mismatch`). For each that does, set `host` to a name the certificate has, or give the server a certificate for the name you use. There is no setting to skip the check.

## An answer that is not what its Content-Encoding says no longer fails the send (D-425, #562)

An HTTP or FHIR destination made a message an ERROR ("terminated") when the partner took it and answered with a body that is not valid in its `Content-Encoding`, such as plain text under `gzip`, and a queue sent the message again. No queue sends it again now. It is still an ERROR, which says that the partner received it, and nothing of the answer is stored ([D-474](#an-http-or-fhir-destination-stores-a-whole-answer-or-none-of-it-d-474-561-577)).

## A TCP/MLLP destination with TLS names the partner in the handshake (#595)

A TCP/MLLP destination with a `tls` object now sends its `host` in the TLS handshake (SNI), without a dot at its end. A `host` that is an IP address, or no valid host name (one with an underscore, say), is not sent, as before. A partner that serves one certificate and does not look at the name answers as before. One that does look at it can answer differently:

- it answers with the certificate for that name instead of its default one. Sends that failed because the certificate was for another name then work. If `tls.ca` holds only the issuer of the default certificate, sends that worked now fail: add the issuer of the other one.
- it refuses a name that it does not know, which can be so when `host` is a name of your own for the partner. Sends then fail in the handshake. Set `host` to the name the partner uses, or to its IP address if its certificate has that.

To see before the upgrade what a partner answers, compare `openssl s_client -connect host:port -servername host </dev/null` with the same command and `-noservername` in place of `-servername host`.

## The server's connections turn JIT off (#603)

The server now sends `options=-c jit=off` when it connects to Postgres. A connection pooler between the two can refuse that, as it can the `statement_timeout` the server already sends: PgBouncer takes it once `options` is in its `ignore_startup_parameters`, and then leaves it out, so turn JIT off on the database instead (`ALTER DATABASE <name> SET jit = off`). If `DATABASE_URL` has an `options` parameter of its own, that one counts, so add `-c jit=off` to it. The `PGOPTIONS` environment variable no longer counts: put what it sets in that parameter too.

## Kafka and AMQP brokers are no longer given a name that Java refuses (#601)

This concerns KAFKA and AMQP connectors with `useTls` whose broker is given by a name that ends in a dot, or that has an underscore or another character that host names cannot have. A broker that runs on Java, as Kafka does, refused such a name in the TLS handshake, so the connector could not connect. It now can.

Another broker, or a proxy in front of one, may have accepted the name, and can now answer differently if it picks its certificate or its target by name:

- AMQP: a dot at the end is left out of the name. A `host` that is no valid host name is not sent.
- Kafka: when one name in `brokers` is of that kind, no broker is given a name, those with a valid name included.

It then answers with its default certificate. If that is not for the host, or not from the issuer in `tls.caCertId`, the connection fails: use a valid host name for the broker.

## A save of a global script or a collection needs its revision (D-442)

A global script, a collection and a collection record now have a revision, which every change raises. A save made on an older one is refused with 409, and nothing is changed. The pages send it by themselves, but a tab that was open before the upgrade gets 400 for such a save until it is reloaded. A client of the API has to be changed before the upgrade if it saves global scripts or collections:

- `PUT /global-scripts` needs `revisions` with the number of each script it changes, by script or by language, such as `{ "deploy": "...", "revisions": { "deploy": 3 } }`. `GET /global-scripts` gives them; 0 is a script that was never saved. Without it the answer is 400.
- `PUT /collections/:id` needs `revision`, from `GET /collections/:id`. Without it the answer is 400.
- `PUT /collections/:id/records/:recordId` takes `revision`, and works as before without it: the edit is then written over what is stored, a change somebody made in between included. Send it if your client can: `GET /collections/:id/records` gives it. The answer is now `{ "id": "...", "revision": 4 }`.

`PUT /roles/:id` takes `revision` as well, and works as before without it (D-444). `GET /roles` gives it.

After a 409, read again and make the change on what is stored now. Channel scripts are not affected: `getCollection(...).update` is never refused.

The migrations add a column to four tables. That is quick on a large `collection_records` too, because Postgres does not rewrite the table for it.

## Certificates edited on the page may have lost their private key (#645)

In earlier versions, changing anything about a certificate on the **Certificates** page, even only its description, also deleted its stored private key. The page did not say so, and nothing brings the key back after the upgrade. From this version on, an update keeps the key unless you paste another one or press **Remove Private Key**. Changes made through the API kept the key all along, unless the request sent `privateKeyPem` as `null` or empty.

**A channel that uses such a certificate still runs, and fails at its next deploy or server restart**, the restart of this upgrade included: an HTTP source with `scheme` HTTPS, or an HTTP, KAFKA or AMQP connector with a client certificate. The error is `Server certificate <id> has no private key; cannot terminate TLS` or `Client certificate <id> has no private key; cannot use for mutual TLS`.

So before you upgrade or restart, list the channels that need a key which is not there:

```sql
SELECT ch.name AS channel, c.name AS certificate, c.id AS certificate_id
FROM (
  SELECT id AS channel_id, source_connector_properties -> 'tls' AS tls FROM channels
  UNION ALL
  SELECT channel_id, properties -> 'tls' FROM channel_connectors
) used
JOIN channels ch ON ch.id = used.channel_id
JOIN certificates c ON c.id::text IN (lower(used.tls ->> 'serverCertId'), lower(used.tls ->> 'clientCertId'))
WHERE coalesce(c.private_key_pem, '') = '' AND ch.deleted_at IS NULL
ORDER BY 1, 2;
```

It also lists a connector whose TLS is off, which needs no key. Open each other certificate it lists on the **Certificates** page of the version you run, paste its key (from where the certificate was issued, or from `private_key_pem` in a database backup made before the edit), and press **Update**. Then run the query again: it should list nothing more. Until you have upgraded, a later edit there deletes the key again.

The query does not see a certificate that no connector uses at the moment. `SELECT name, type FROM certificates WHERE coalesce(private_key_pem, '') = ''` lists every one without a key; a CA certificate needs none. After the upgrade, the page's **Private Key** column shows the same.

## A sent message that may be stored is answered 500, not 409 (D-459, #683)

`POST /channels/:id/send-message` answered 409 also when the server failed while it was storing the message, for example because the connection to Postgres broke. The message can be stored then all the same, so a client that sent it again could deliver it twice. That failure is now answered 500 with the code `INTERNAL`.

If a client of yours sends messages this way, check what it does with each answer:

- 404 and 409: the channel is not there for you, not deployed or not started, and nothing was stored. Sending again later is safe.
- 500, a proxy's 502 or 504, or no answer at all: it is not known whether the message is stored. Wait a moment and look for it in the channel's messages before you send it again. A client that sends again by itself after one of these can make a duplicate.

The console says so too: "It is not known whether the message to ... arrived."

`POST /channels/:id/messages/:msgId/reprocess` answered 500 for this before, and still does. The same holds for it: look for the new message before you reprocess again. In the answer to `bulk-reprocess`, each message without a `newMessageId` now has a `code` beside its `error`, and `INTERNAL` means that the new message may be there (D-460, #685). These answers no longer carry the failed SQL statement; the server log has it.

## The text of a failed database statement is shorter (#688)

When one of the server's own database statements fails, the error text says why and no longer holds the statement: `Failed query (23505, notes_body_idx)`, where it went on with `: insert into "notes" ...`. The text is in API answers, alert emails, the errors stored with messages, events and the `errMsg` of log lines. Nothing changes in texts stored before the upgrade.

- **Alerts:** a pattern (regex) that names a table or a part of a statement no longer matches. Use the error code or the constraint, or `^Failed query` for any of them. Look for it in the patterns of your alerts, and in log monitoring that reads `errMsg`.
- **Log:** the statement is in a field of its own, `statement`, beside `errMsg`. On the request line of a 500 it is `err.statement`. More error lines now have `name` and `stack` too.
- **API clients:** `POST /connectors/test` answers 500 `INTERNAL` when the database could not be read for a certificate, and `POST /channels/import/mirth` when the import failed for a reason that is not in the file. So does `PUT /channels/{id}/dependencies` when the existing dependencies could not be read. All three were 400. A file or a setting that is wrong is still 400.

## The id of a message is a number everywhere (D-463, #686)

The answers of `POST /channels/:id/send-message`, `POST /channels/:id/messages/:msgId/reprocess` and `bulk-reprocess` gave the id of the new message as text (`"messageId": "47"`), and the lists gave it as a number. They all give a number now (`"messageId": 47`).

- **API clients:** a client that reads the id strictly as text, or compares it with text, needs a change. One that puts it in an address needs none. The id can go into `bulk-reprocess` and `DELETE /channels/:id/messages/bulk` as it is.
- **Scripts:** `routeMessage(...).messageId`, `connectorMessage.messageId` in a JavaScript destination and `$s('sourceMessageId')` in a channel that takes messages from another channel are numbers. Look for `===`, `!==`, `switch`, `typeof` and text methods such as `padStart` on them, and for `+`, which adds two numbers where it joined two texts. An id that a script put into a map before the upgrade is still text, and so is `sourceMessageId` of a message that was stored before it. The fields of a collection's records are always text, also for new records, though `find` takes a number too. So compare with `String(...)` on both sides.
- **What a script sends:** JSON that a script builds from an id has a number where it had text (`{"id":47}`), and the `body` of `httpFetch` has to be text. Use `String(...)` where the receiver needs text.
- **Log:** `messageId` is a number in every line. A log query that looks for `"messageId":"47"` has to look for `"messageId":47`. The audit event of a reprocess has `newMessageId` as a number too.
- **Database destinations:** `${messageId}` puts the same value into a column as before, text or number. MySQL gets it as a number now: `JSON_OBJECT` makes a number of it, and `WHERE text_column = ${messageId}` compares numbers, which does not use the column's index. Use `CAST(${messageId} AS CHAR)` there.
- **Alerts (#693):** the warning that an alert could not be handed to its target channel now says why, in `errMsg`, and for a failed database statement in `statement`.

## A backup that could not be checked is kept (#694)

`docker/check-dump.sh` called a good dump damaged when the Docker client lost its connection during the check, and `docker/backup.sh` then deleted it. On Linux the check itself caused that, for some runs and not for others, once a dump was large (it did in 4 of 10 runs with 32 MB). It no longer does. It also asks again after any other lost connection, and says `NOT OK` only when `pg_restore` itself refused the dump or it lacks GalvaniGraph's tables (D-465). If the check still can't be run, `backup.sh` exits 2 and keeps the dump as `galvanigraph-<UTC time>.dump.unchecked`.

- Change your nightly job's clean-up so that it deletes these files too, or they pile up, and they hold PHI. The new line is in [Backup & restore](backup-restore.md#logical-backup-with-pg_dump-recommended).
- If your nightly job reported `NOT OK` beside a Docker error, such as `connection reset by peer`, the dump was probably good, and there is no backup from that night. Take one now.
- If you copied the scripts elsewhere, copy `backup.sh`, `repair-dump.sh` and `check-dump.sh` together: the first two now leave the renaming to the third, and fail beside an older one.

## A broken database connection no longer stops the server (#699)

When a connection to GalvaniGraph's own database broke during a transaction, as when Postgres restarts, the server logged `Uncaught exception. Shutting down` and exited with code 1. Now only what used the connection fails, and the next statement opens another. The log line is a warning, `The database ended a connection; the pool opens another when it needs one`. It replaces the error `Unexpected database pool error`, so change log monitoring that looks for that text.

A message that cannot be recorded in Events as deleted or resent is now not deleted or resent: the request is answered 500 (D-466, #691).

## Production and Raw storage keep the source map, and a reprocess runs with it (D-567, #756)

A reprocess ran without the source map of the original, so a filter or a script that reads a file name, a header or a DICOM tag there decided differently from the first time. It now gets that map.

- **A channel in Production or Raw storage now keeps the source map of every message**, where only some sources did. It can hold patient data: the tags of a DICOM image, the row of a database source once more, the query string of an HTTP request. It is encrypted, pruned and removed with the raw content, and the message browser shows it to who may read that. Plan for the disk it takes.
- **A message stored by such a channel before the upgrade can be without one.** A reprocess of it still runs with nothing but `reprocessedFrom` and `correlationId`, and does not say so. Look at what it was sent to when a filter or a script reads the source map.
- A message whose stored source map cannot be read is not reprocessed, and the answer says why.

## A message stops after 25 channels, also through queues and scripts (D-433, D-468, #512, #588)

A message that has gone from channel to channel 25 times is not handed on again, which ends a routing loop. There were two limits, 10 for CHANNEL destinations and 25 for a script's `routeMessage`. Each counted only its own hand-offs, and began again with a queue in the loop or a restart in between, so such a loop went round without end, storing a message at each turn. Both are now one count of 25, kept with each message handed on after the upgrade.

- A chain of more than 25 hand-offs that worked because the two were counted apart, or because a queue began the count again, is now refused. Its error and the alert say `Channel routing loop detected`. Change where a channel sends, or join channels. Then reprocess the messages that were refused, which also sends them again to the channel's other destinations; a Resend is refused again.
- A CHANNEL destination passes a message on up to 25 times instead of 10, so a loop of CHANNEL destinations alone makes more messages before it ends. One that hands each message on twice doubles them at every turn.
- A CHANNEL destination that is refused ends in ERROR, and its queue does not try again. `routeMessage` throws, so what ends in ERROR is what a script that throws there fails. For a JavaScript destination that is the send, which its queue does not try again either, whatever the retry count. That goes for its own hand-off only: when the channel it calls is the one that is refused, that is an [error of that channel](#the-target-channels-response-mode-decides-what-a-sending-channel-is-told-d-480-582).
- A script of the target channel sees a source map for a message that `routeMessage` sent, where it was empty: `connectorType`, which is `SCRIPT`, and `channelHops`. The script of a JavaScript destination does not: `sourceMap` is always empty there. `${connectorType}` and `${channelHops}` in a destination template, and metadata columns mapped to these names, get a value too. Look for scripts that test whether `sourceMap` is empty, and for `$('connectorType')` and `$('channelHops')`, which look there last.
- The source map holds the count, and for a message from a CHANNEL destination the ids of the message it came from. Every channel that keeps raw content [stores it](#production-and-raw-storage-keep-the-source-map-and-a-reprocess-runs-with-it-d-567-756).

## The tags are shown to everyone who can read channels (D-472, #637)

`GET /api/v1/tags` takes `channels:read` instead of `settings:read`. The dashboard now shows each channel's tags, and the tag filter, to every built-in role, and no longer records a denied attempt for each visit. Someone with access to some channel groups sees the name of every tag, those used only on other channels too, so rename a tag whose name should not be read by everyone. A role you made, or an API key, that holds `settings:read` without `channels:read` can no longer list the tags: give it `channels:read`. Changing and assigning tags still takes `settings:write`.

## Queue mode On Failure keeps the order (D-469, #568)

With queue mode On Failure a new message now waits behind those on the queue, so one that keeps failing holds back all that follow it: set a retry count, or switch on **Skip Past a Failed Message**, which keeps no order.

## The target channel's response mode decides what a sending channel is told (D-480, #582)

`routeMessage` no longer throws for an error in the target: it gives `success: false`, so a script that should fail on it needs `if (!r.success) throw new Error(r.error)`. An error that the target's response mode does not report now shows and alerts only in the target, also for a CHANNEL destination, so give such a target an alert of its own.

## Response mode None sends no response (D-493, #416)

An MLLP source of such a channel answered like "After destinations" and now writes nothing: a sender that waits for an acknowledgement needs another mode. An HTTP source sent what the first destination was answered as its body, and now sends the status code alone.

## A message that a server stop interrupts 3 times ends in ERROR (D-495, #401)

Crash recovery ran it again at every start. Reprocess it yourself once you know why the server stopped. Migration `0032_interrupted_runs` adds a column to `connector_messages`.

## A source starts while its partner is down (D-498, #417)

An SFTP, Email, Database, Kafka or AMQP source whose partner could not be reached failed the start, and stayed stopped. The channel now starts, raises a `SOURCE_CONNECTOR` alert at once and goes on trying, so STARTED no longer says that the partner answered: have an alert for it.

## A FILE or SFTP source whose list of sent files cannot be read takes no file (D-500, #739)

It logged that and took every file, also those it had sent already. It now waits, raises a `SOURCE_CONNECTOR` alert and tries again at each poll. The list is `.galvanigraph-quarantine.json` in the source folder, or one under an earlier name. See [what to do about a damaged one](../user/connector-reference.md#sftp-what-it-does).

## An alert can be for one stage of a channel (D-497, #417)

The page offered Source filter, Preprocessor script and the other stages, and no failure was ever raised under them. Alerts for those stages now fire. An alert for Source connector or Destination connector is for the scripts of that connector too, as before. In an email, `${errorType}` is the stage, such as `SOURCE_FILTER`, and with several destinations that failed it can be more than one.

## An HTTP or FHIR destination stores a whole answer or none of it (D-474, #561, #577)

An answer larger than 50 MiB (`maxResponseBytes` on the destination), or whose compressed data is damaged, is not stored, and the message is an ERROR: final after a 2xx, retried after any other status. All HTTP and FHIR destinations now send the same way, so a failed send names its cause (`connect ECONNREFUSED ...`) in place of `fetch failed`. See [HTTP](../user/connector-reference.md#http).

## A send whose address names a missing variable is refused (D-482, #414, #512)

A `${name}` that the message has no value for, in an HTTP or FHIR URL, a query parameter or an email address, is now an ERROR and nothing is sent. No queue retries it, nor one for a Kafka topic, an AMQP routing key or a target channel. A value filled into the path or query of a URL is percent-encoded: take out encoding that a script does itself. See [the connector reference](../user/connector-reference.md#variables-that-decide-where-a-message-goes).

## A value a script takes out of a map stays out, and `NaN` is no longer null (D-509, D-510, #724)

An entry of the channel, connector or response map that a later script deleted or set to `undefined` kept its earlier value, and the destinations sent it. It is gone now for every later script and destination. A script that relied on the old value coming back has to leave the entry alone.

`NaN`, `Infinity` and a date that is not valid became null when the script ended. They are now the text of their name (`NaN`, `Invalid Date`), in the global maps too, and a destination sends that text. Look for scripts that put the result of `parseFloat`, `Number` or `new Date` in a map: a check such as `$c('dose') || 0` in a later script saw null and used 0, and now gets `'NaN'`. Check the number before you store it.

Destinations that do not wait for each other no longer share the channel and response maps while they run (D-511). Each starts with them as the source left them, as in Mirth. A destination that reads what an earlier one put there has to wait for the previous one.

A script that changes an entry of `sourceMap`, also with `$s(key, value)`, now fails with an error, and so does `$cfg(key, value)`; the write was lost before. Use `channelMap`.

## Text in another charset is marked, and read the same on every Node (D-483, D-484, #415, #427)

A TCP/MLLP, File or SFTP source marks a message with bytes that are not valid in its `charset` (`charsetError` in the source map, a warning in the log). With `ascii`, a byte above 0x7F was read as another letter and is U+FFFD now. An HL7 v2 message that a script changes keeps its trailing empty fields and components, and `getRaw` and `getSegmentString` return them too. On Node 24.13 and earlier, text in KOI8-U, IBM866, Windows-1253, Windows-1255, windows-874 or GBK was read with some wrong characters; it is now read as later versions do.

## A script's `NaN` and a search without a value are errors (D-542, D-543, #727)

A script that gives `NaN`, `Infinity` or a date that is not valid to `httpFetch`, `dbQuery` or a collection now fails with an error that names the place. It became null before: a query parameter was NULL, a new `expireAt` meant "never expires", and for most other values the collection refused the call. Check the number in the script, and pass `null` where you mean an empty value.

`getCollection(name).find()` now fails when a condition in `match` or `filter` is `undefined`, or when `match` or `filter` itself is given as `undefined` or `null`. It searched without that condition before, and could return the record of another patient. Leave out the key of a condition you do not want.

## What a JavaScript destination's script changes in the maps is kept (D-544, #728)

The script of a JavaScript destination now has the three maps of its message, as every other script does. It had the entries of all three in `channelMap`, and `connectorMap` and `responseMap` were empty. In such a script, read an entry of the connector map with `$co` and one of the response map with `$r`; `$` still finds an entry in any map. When more than one map has the name, `$` takes the entry of the response map, then the connector map, then the channel map, as in every other script; the channel map's came before the connector map's.

What the script changes in the maps was lost when it ended. It now reaches the destination's response transformer, and the changes to the channel and response maps also reach the destinations that wait for it and the postprocessor, as in Mirth. Look for such a script that sets or deletes an entry that one of those reads.

A message that waits on the queue of such a destination during the upgrade was stored without the three maps apart. When the script uses a map, that message ends in ERROR with "they were not kept when the message was routed", and a resend of it is refused. So let these queues empty before you upgrade, or reprocess those messages afterwards.

## A target that names no destination is an error or a warning (D-549, #746)

`destinationSet` ignored a target that the channel does not have. So `removeAllExcept` with a misspelled name, or with a lookup that found nothing, sent the message to no destination, and it counted as done. Now, in a source filter or transformer:

- A target that is `undefined`, `null`, `NaN` or an infinite number is a script error in `remove`, `removeAllExcept` and `add`, and the message ends in ERROR.
- `removeAllExcept` with only destinations that the channel does not have is a script error too. `removeAll()` and an empty list still send to none.
- Any other target that the channel does not have writes a warning in the message's script log.
- `contains` with a list is false when the channel does not have one of them. It left that one out before, so `contains(['Lab', 'Labb'])` was true when the message goes to Lab.

Look for channels that route by a value of the message, such as `removeAllExcept([$s('contextPath')])`, and that get values no destination is named for. Those messages end in ERROR now, and an HTTP client gets an error answer. To send them nowhere on purpose, ask `destinationSet.contains(...)` first and call `removeAll()`: see [Choosing destinations](../user/scripting-api.md#choosing-destinations).

## A partner's answer that could not be read is marked (D-514, #722)

The answer to a TCP_MLLP, HTTP or FHIR destination that could not be read as it was sent is stored as before, with U+FFFD for what could not be read. The message browser now shows the reason under Response Error, and a response transformer, the postprocessor, a CHANNEL destination with `waitForResponse` and a script's `routeMessage` get it as `charsetError`. The result of a script's `httpFetch` has `charsetError` too when its body could not be read (#758). Whether a message counts as sent has not changed. Answers stored before the upgrade have no mark.

## A failed alert is tried again, and marked (D-527, #336)

An alert email that failed, or an alert that could not go into its target channel, was sent once and left a line in the server log. It is now tried three more times over about 6 minutes, and one that still fails has a mark on the Alerts page ([what to do](resource-and-observability.md#when-an-alert-does-not-arrive)). Without a mail server set, each email alert now ends in that mark: set one on the Settings page, or remove the action.

- **Log monitoring:** `Failed to send alert email` and `Failed to dispatch alert to channel` are gone. Look for `An alert was not delivered` (ERROR, after the last try) and `An alert was not delivered yet: it is tried again` (WARN).
- **Events:** `ALERT_DELIVERY_FAILED` is new. `ALERT_SENT` is written once for an email, when it was sent or given up.
- **API:** the actions of `PUT /alerts/:id` take the `id` that `GET` gives them. Send it, or the action counts as a new one, which loses its mark and ends a try that waits.

## A message export takes the filters of the message list (#835)

`GET /api/v1/channels/:id/messages/export` took `startDate` and `endDate`, and left out any other filter without a word. It now takes what the list takes, `receivedFrom` and `receivedTo` among them, and answers 400 to a parameter it does not know: change a script that sends the old names. Both the export and the list, `GET /api/v1/channels/:id/messages`, answer 400 to a `metaDataValue` without a `metaDataColumn`, which the list used to ignore.

## Newer notes

This page takes no more notes on single changes (D-593). Each newer one is a file in [upgrade-notes](upgrade-notes/): read those too.

## Standard upgrade (Docker)

1. Get the new code. Nothing changes until step 3. There are no published images; the stack builds from source.

   ```bash
   git pull
   ```

2. **Back up** into a directory outside the checkout and outside the one your nightly job cleans up, and note the file's name. Create the directory once. Go on only if it prints `dump OK`. An install [created as Mirthless or GalvaniFlow](#renamed-from-mirthless-or-galvaniflow) sets its names as [Backup & restore](backup-restore.md#logical-backup-with-pg_dump-recommended) shows.

   ```bash
   sh docker/backup.sh /pre-upgrade-backups
   ```

3. Rebuild and restart. The server container migrates when it starts.

   ```bash
   docker compose -f docker/docker-compose.prod.yml up -d --build
   ```

4. Verify: the health check goes through nginx to the server and answers with status `ok`.

   ```bash
   curl -fsS http://localhost/health
   docker compose -f docker/docker-compose.prod.yml logs server | grep -i migrat
   ```

Watch the server logs for `[migrate] migrations applied` before the startup banner.

## Renamed from Mirthless or GalvaniFlow

The project was called Mirthless until 2026-10-27 (D-205), then GalvaniFlow until 2026-11-16 (D-309), and is now GalvaniGraph. Upgrading an install created under either old name has these one-time effects. Below, `<old>` is the name your install was created under: `mirthless` or `galvaniflow`.

**Database name and user.** New installs default to database and user `galvanigraph`.
Postgres applies `POSTGRES_DB` / `POSTGRES_USER` only when it first creates the data
volume, so an existing volume still holds database `<old>` owned by user `<old>`.
Nothing in the code depends on the database name; keep using the old one:

- **Docker prod stack:** set `POSTGRES_DB=<old>` and `POSTGRES_USER=<old>` in the
  same place you set `POSTGRES_PASSWORD`. `docker/docker-compose.prod.yml` builds the
  server's `DATABASE_URL` from these three, so leaving them unset points the server at a
  `galvanigraph` database that does not exist in the old volume.
- **Server role:** the default for `POSTGRES_APP_USER` is now `galvanigraph_app`. A GalvaniFlow
  install already has `galvaniflow_app`; set `POSTGRES_APP_USER=galvaniflow_app` to keep
  using it. Left unset, the migration step creates `galvanigraph_app` with the same
  grants and the old role sits unused.
- **Local / non-Docker:** keep your existing `DATABASE_URL` in `.env`
  (`postgresql://<old>:...@.../<old>`). The dev compose (`pnpm docker:up`) keeps
  the same volume, so the old databases are still there; for `pnpm test:integration`,
  point `DATABASE_URL` at `<old>_test`. Or start fresh with `pnpm docker:reset`,
  which deletes the dev volume and its data.
- The data volume keeps its name (`docker_postgres_data`; the compose project is named
  after the `docker/` folder), so no data moves. Only the containers are renamed:
  `<old>-db-prod`, `<old>-server` and `<old>-web` become
  `galvanigraph-db-prod`, `galvanigraph-server` and `galvanigraph-web` (dev: `<old>-db`
  becomes `galvanigraph-db`). Update any backup cron jobs or scripts that name a container.

**Other changes:**

- **CLI:** removed (D-280). Scripts call the REST API; see `docs/ops/api-automation.md`.
- **Prometheus metrics** are renamed from `<old>_*` to `galvanigraph_*` (for example
  `galvanigraph_messages_processed_total`). Update dashboards, alert rules and recording
  rules.
- **Web UI:** each user signs in once more after the upgrade (the browser stores the
  session under a new key). The light or dark theme carries over.
- **Wire defaults** change from `MIRTHLESS` or `GALVANIFLOW` to `GALVANIGRAPH`: the DICOM
  source AE title and destination calling AE title for new connectors, MSH-3 in generated
  test HL7 messages, and the control-ID prefix of the fallback ACK sent for unparseable HL7.
  Existing channels keep the AE titles saved in them. If a trading partner checks these
  values (for example a PACS that allow-lists calling AE titles), tell them before you
  create new channels or rely on the fallback ACK.
- **File and SFTP sources:** the quarantine ledger is now `.galvanigraph-quarantine.json`.
  An existing `.galvaniflow-quarantine.json` or `.mirthless-quarantine.json` in the
  watched directory is still read and merged into it, so quarantined files stay quarantined.
- **Email sources:** processed emails are now marked `$GalvaniGraphDispatched`. Emails
  marked `$GalvaniFlowDispatched` or `$MirthlessDispatched` by an older version still
  count as dispatched.

## Standard upgrade (local / non-Docker)

```bash
# Stop the server first: an old one must not work on a migrated database.
git pull
pnpm install
pnpm db:migrate     # apply new migrations to the running Postgres
pnpm build
pnpm start          # or pnpm dev
```

## Downtime expectations

GalvaniGraph is currently a **single-instance** deployment (no clustering yet — see the
ROADMAP). A schema migration therefore implies a short restart window:

- **Low-downtime:** most migrations are additive (new tables/columns) and complete in
  seconds. Downtime is essentially the container restart time.
- **Long migrations:** a migration that rewrites a large table (e.g. adding a NOT NULL
  column with a backfill) can hold locks. For big message tables, plan a maintenance
  window, and consider quiescing inbound connectors first (stop channels) so no new
  messages queue during the migration.
- There is **no zero-downtime rolling upgrade** today because a second instance would
  race on the same schema/migrations. Treat upgrades as stop → migrate → start.

To minimize impact: schedule during low volume, stop source connectors/channels ahead
of time if a migration is heavy, and keep the pre-upgrade dump handy.

## Rollback

**Migrations are forward-only.** There are no automated `down` migrations. To roll back
a bad upgrade:

1. Stop the new server (`docker compose ... stop server web`).
2. Restore the **pre-upgrade Postgres dump** (see
   [backup-restore.md](backup-restore.md)) into a fresh database, without its last step,
   which would start the new version and migrate it again. This is the only safe
   way to undo a schema migration — reverting just the code while leaving a newer schema
   in place is unsupported and can corrupt data.
3. Redeploy the **previous** image/code version. A version from before 2026-11-23 has no `docker/backup.sh`, so a nightly job that calls it fails until you upgrade again: copy `docker/backup.sh` and `docker/check-dump.sh` elsewhere first and point the job there.
4. Start the old server; it will see its own schema already migrated and boot normally.

Because rollback means a database restore, **the pre-upgrade `pg_dump` is mandatory** —
do not skip step 2 of the upgrade. Test upgrades in staging first whenever a release
includes migrations.
