# Deploying GalvaniGraph

This guide covers a single-node production install with the Docker Compose stack in
`docker/docker-compose.prod.yml`. Read [TLS & PHI-in-transit](tls-and-phi.md) and
[Backup & restore](backup-restore.md) before you route real patient data through it.

## What you get

| Service | Image | Purpose |
|---|---|---|
| `db` | `postgres:17-alpine` | All configuration and message storage |
| `server` | built from `docker/Dockerfile.server` | API, engine and every connector listener |
| `web` | built from `docker/Dockerfile.web` | nginx serving the admin UI on :80 and proxying `/api` to the server |

There are no published images yet. The stack builds from the checked-out source, so the
version you run is the commit you have checked out. Tag or pin that commit.

## First install

1. Copy `.env.production.example` to `.env` at the repository root and fill in every
   `CHANGE_ME`:
   - `POSTGRES_PASSWORD`: required; compose refuses to start without it. The password of
     the superuser that owns the tables and runs migrations.
   - `POSTGRES_APP_PASSWORD`: required, and different. The server connects as its own role
     (`galvanigraph_app`), which owns no application tables; the migration step creates it with this
     password. Use letters and digits only (`openssl rand -hex 24`) for both, as they go into
     connection URLs. See [Database roles](upgrade.md#database-roles).
   - `JWT_SECRET`: at least 32 random characters (`openssl rand -base64 48`).
   - `CONTENT_ENCRYPTION_KEY`: 64 hex characters (`openssl rand -hex 32`). Set it
     before you create anything. Data source passwords, alert webhooks and the client secret of single sign-on are stored encrypted with it,
     and channels with **Encrypt stored data** refuse to deploy without it. Keep it with
     your backups: losing it makes that data unreadable.
   - `FRONTEND_URL`: the URL users open, for CORS, the links in alert webhooks and the way back from single sign-on.
   - `TRUST_PROXY`: the number of proxies in front of the app (1 for the bundled nginx).
   - `TZ`: the time zone of the server, for example `America/Chicago`. A script that names no
     zone reads and writes local times in it, and so does `new Date()`; the acknowledgements the
     server writes carry its offset. Without it the container runs in UTC, so a channel that
     moved from Mirth Connect would write its local times some hours off, without an error. Use
     the zone of the Mirth server. **System Info → Overview** shows the zone in use. The server does not
     start with a name it does not know, spelled exactly, nor with an empty
     `TZ=`: Node would run in another zone and say nothing. Leave the line out for the default.
   - `SCRIPT_HTTP_ALLOWED_HOSTS` (optional): internal hosts channel scripts may call with
     `httpFetch`, comma separated, for example `lis.hospital.local,10.20.0.15`. Without it
     scripts can reach public addresses only.
   - `PROXY_ALLOW_UNRESOLVED_NAMES` (optional): see [Behind an outbound proxy](#behind-an-outbound-proxy).
   - `SCRIPT_MEMORY_LIMIT_MB` (optional, at least 128): how many megabytes the scripts of one process may use before the process is ended. Without it, a quarter of the memory of the container or computer, between 256 and 1,024. See [Scripts run in processes of their own](resource-and-observability.md#scripts-run-in-processes-of-their-own).
   - `FILE_CONNECTOR_ROOTS` (optional): the directories File sources and File destinations may
     use, and DICOM Listeners may store files in and DICOM Senders may send from, as absolute
     paths inside the server container, comma separated, for example
     `/srv/galvanigraph/files`. Mount a volume there in `docker/docker-compose.prod.yml`. Without
     it every File and DICOM connector refuses to deploy. The server's own directories (`/app` in the
     image) and `/proc`, `/sys` and `/dev` are refused even inside a root. See
     [FILE security](../user/connector-reference.md#file-security).
2. Build and start:

   ```bash
   docker compose -f docker/docker-compose.prod.yml up -d --build
   ```

   The server container runs migrations as the owner, grants and checks its own role, then
   runs an idempotent seed and starts as that role. A failed migration or role check stops
   the container rather than serving a half-migrated schema or running as the superuser.
3. Sign in at `FRONTEND_URL` as `admin` / `Admin123!`. You must choose a new password
   before anything else works. Do this immediately: until you do, the admin account is
   on a published default password.

The seed creates the admin user, the Default channel group and default settings only, and the
admin user only in a database without accounts. It runs at every start, and a later one
leaves accounts and their roles as they are. Example
channels and demo data are added only with `SEED_DEMO_DATA=true`; leave it off for
anything that will carry real data.

Before you create accounts for other people, read [Access control](../user/access-control.md): what each role can do, how sessions end, and what access control cannot limit.

## Listener ports

Source connectors (TCP/MLLP, DICOM, HTTP sources) open their own ports inside the
`server` container. Sending systems can only reach the ports you publish.

- Publish one contiguous range with `LISTENER_PORT_RANGE` in `.env` (default `6661-6670`;
  the older name `MLLP_PORT_RANGE` still works), and give each inbound channel a port
  inside it. The range is for every kind of listener, not only MLLP: an HTTP Listener or
  DICOM listener channel needs a port inside it too. A channel that listens on a port
  outside the range deploys and starts without any error, and nothing can reach it.
- For ports that do not fit one range (for example DICOM on 104 or 11112), add a line
  per port under `server.ports` in `docker/docker-compose.prod.yml`.
- The API and UI do not need extra ports; they go through nginx on :80. That port is plain
  HTTP, so the compose file publishes it on `127.0.0.1` only. Put a TLS-terminating proxy on
  the same host in front of it, or set `WEB_BIND=0.0.0.0` in `.env` when TLS is terminated
  on another machine in front of this one. `WEB_PORT` changes the port.
- Put TLS in front of the published listener ports (a TLS-terminating load balancer or
  the connector's own TLS settings), per [TLS & PHI-in-transit](tls-and-phi.md).
- Outbound connectors need no published ports, but your firewall must allow the server
  to reach its destinations.

## Behind an outbound proxy

Set `NODE_USE_ENV_PROXY=1` with `HTTP_PROXY`, `HTTPS_PROXY` and, for hosts to reach without it, `NO_PROXY`
in the server's environment. Requests over HTTP and HTTPS then go through the proxy: those of channels too,
but not databases, SFTP, mail, queues, TCP/MLLP or DICOM.

Script `httpFetch`, alert webhooks, the single sign-on provider and **Test Connection** of an HTTP or FHIR server
may not reach loopback, cloud metadata and other reserved addresses, and scripts no private ones either.
The server looks each name up and checks its addresses before the proxy gets the request (D-701):

- **The proxy needs rules of its own.** It looks the name up again and connects, so it has the last
  word on where a request goes. Have it refuse loopback, link-local (`169.254.0.0/16`, `fe80::/10`), the cloud
  metadata addresses, and private networks as far as your channels do not need them.
- **A name that the server cannot look up is refused,** with an error that says so. If only the proxy can look names up
  in your network, set `PROXY_ALLOW_UNRESOLVED_NAMES=true`. Any lookup that
  fails then counts as such a name, whatever the cause, also when a name server is down for a moment. The
  request is sent on unchecked, and the proxy's rules alone decide. A name whose lookup succeeds is checked all the same.

The requests of deployed HTTP and FHIR destinations are not checked, with or without a proxy.

## Operating it

- Upgrades: [Upgrade procedure](upgrade.md). Always back up first.
- Health, metrics and logs: [Resource sizing & observability](resource-and-observability.md).
- Keep a restart policy on the server: nothing else starts it again after a crash.
- Give the server more than 30 seconds to stop: it uses up to 30 to let the messages under
  way end, and is killed in the middle of them if the container's grace period is shorter. The
  production compose file sets `stop_grace_period: 45s`; a Docker run of your own needs
  `--stop-timeout 45` (the default is 10), and Kubernetes
  `terminationGracePeriodSeconds: 45` (the default is 30).
- Capacity: [Soak test](soak-test.md) baseline (memory, latency, database growth at 100 msg/s).
- When PostgreSQL runs on another machine and the network between them drops without an
  error, a statement waits up to 60 seconds longer than `DATABASE_STATEMENT_TIMEOUT_MS`
  (3 minutes by default) and then fails. A connection that only waits is given up after about
  20 seconds. With the limit set to 0, a statement sent after the drop waits until TCP gives
  up, about 15 minutes on Linux, as does one of the job queue, which has connections of its own.
- Backups: [Backup & restore](backup-restore.md).
- Before carrying PHI: work through the operator checklist in
  [HIPAA / security checklist](hipaa-security-checklist.md) and set up TLS per
  [TLS & PHI in transit](tls-and-phi.md).
- Silent interfaces: add an alert with the trigger **A started channel receives no messages**
  for each inbound interface, set to a window longer than its normal quiet periods. A feed that
  stops sending is otherwise invisible until someone notices missing results.

## Known limitations in this release

- **Single node.** Run one `server` container. There is no clustering or HA failover; two
  servers against one database will both run every deployed channel.
- **PostgreSQL only**, by design, for GalvaniGraph's own storage. The Database connector can
  still talk to other databases.
- **DICOM is beta.** It has no TLS support yet.
- **Not built yet:** extracting attachments from inbound messages, multi-threaded
  destination queues, and FTP/SMB/S3/WebDAV file transports. The UI no longer offers them.
- **Email source over POP3:** a crash during a poll sends emails again that were not yet removed from the server
  ([connector reference](../user/connector-reference.md#email-over-pop3)).
- **Email source over IMAP:** after processing an email, GalvaniGraph sets the IMAP keyword
  `$GalvaniGraphDispatched` on it before the post-action (mark read, delete or move). An
  email marked `$GalvaniFlowDispatched` or `$MirthlessDispatched` by a version from
  before a rename counts as dispatched too. If the
  post-action fails, later polls, restarts and redeploys retry only the post-action, except that `DELETE` is retried
  only until the next restart or redeploy; after that the email stays, and a warning counts it. An email whose message
  was recorded with an error gets `$GalvaniGraphError` and is left alone. To process an email with a keyword again,
  remove the keyword (each, if it has several) and mark the email unread; one whose post-action still fails is read again
  only after a redeploy or restart. A mailbox that rejects custom keywords (a warning is logged once) can
  still dispatch an email again after a restart if it was left in the folder.
- **Batch files** are ingested as one message. A file with several MSH segments is not
  split.
- Migration 0007 drops message history on upgrade from installs that predate it; see
  [Upgrade procedure](upgrade.md).
