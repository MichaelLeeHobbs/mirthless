# Resource Sizing, Logging & Observability

Operational guidance for running GalvaniGraph: health/readiness probes, Prometheus
metrics, log configuration, and rough sizing. Endpoints below are served by the
Node server on `:3000` (reachable through nginx in the production stack).

---

## Health & Readiness Endpoints

The first three are **unauthenticated** and safe for load balancers / orchestrators. `/health/full` needs a session with `system:info`. They are excluded from HTTP request logging to avoid noise.

| Endpoint | Method | Purpose | Response |
|----------|--------|---------|----------|
| `/health/live` | GET | **Liveness** — process is up. Never touches the DB. | `200 {"status":"ok"}` |
| `/health/ready` | GET | **Readiness** — can serve traffic (DB reachable). | `200` when DB OK (`status:"degraded"` and `startup.failedSteps` when a startup step failed); `503 {"status":"unavailable"}` when the DB is not |
| `/health` | GET | **Health status only** — `{"status":"ok"}` or `{"status":"degraded"}`, nothing else. | `200` for `ok` and for `degraded` from a failed startup step; `503` (`degraded`) only while the DB is unreachable |
| `/health/full` | GET | **Full health** (needs `system:info`) — DB, engine channel counts, memory, uptime, failed startup steps with their errors. | Same status codes as `/health` |

### Startup steps

At startup the server starts the job queue (pg-boss), then the data pruner schedule, which needs the queue, and redeploys what each enabled channel last deployed (its recorded deployment, D-328), never configuration saved since. Channel redeploy does not use the queue, so it runs alongside it, and one failed step never skips another. A step fails when it throws or reports an error, and the queue and the pruner schedule also fail when they have not started after 60 seconds. Channel redeploy has no time limit; it reads every live channel in one query, deploys each once, and fails when any channel could not be redeployed, naming those channels (the others are still deployed). It does not redeploy a channel the script watchdog holds ([below](#a-script-that-hangs-the-server)), which counts as failed, a channel someone undeployed, or an enabled channel that has never been deployed: the last is logged and recorded as a `CHANNEL_NOT_REDEPLOYED` WARN event, and does not fail the step. A step reported failed by its timeout keeps running: if it then succeeds, its failure is cleared and a `Startup step finished after its timeout` WARN line is logged (a queue that starts late then starts the pruner schedule); if it fails, its real error replaces the timeout.

A failed step is logged at ERROR (`Startup step failed`, with `step`), recorded as a `SERVER_STARTUP_STEP_FAILED` event (Events page), and reported by health: `/health/ready` and `/health` answer `200` with `status:"degraded"` (`/health/ready` also names the steps in `startup.failedSteps`: `queue`, `pruner-scheduler`, `channel-redeploy`, `audit-partitions`, `expired-records`; the last two also rerun daily, for the [audit log](audit-log.md) and to delete collection records whose life is over), and `/health/full` adds each step's error and time. Both stay `200` so an instance is not pulled out of a load balancer, which would hide the UI an operator needs to fix it (D-308); alert on `status:"degraded"` instead. A failure stays recorded until the server restarts, or until that step later succeeds, so such an alert clears on the next restart that starts cleanly.

`/health/full` payload:

```json
{
  "status": "degraded",
  "timestamp": "2026-07-12T00:00:00.000Z",
  "uptime": 1234.5,
  "database": { "connected": true },
  "engine": { "deployed": 3, "started": 2, "stopped": 1, "paused": 0 },
  "memory": { "rss": 0, "heapUsed": 0, "heapTotal": 0, "external": 0 },
  "startup": { "failed": [{ "step": "queue", "errMsg": "permission denied for schema pgboss", "failedAt": "2026-07-12T00:00:05.000Z" }] }
}
```

Recommended probe wiring:

- **Liveness probe** → `/health/live` (restart the container only if the process is
  wedged; do not gate on the DB, or a DB blip would restart-loop the app).
- **Readiness probe** → `/health/ready` (pull the instance out of rotation while the DB
  is unreachable).

The Docker healthcheck for the server container uses `/health/live` (see
`docker/docker-compose.prod.yml`).

---

## Scripts run in processes of their own

Channel scripts run in child processes of the server, so one that loops, uses too much memory or crashes takes neither the server nor another channel with it (D-574). In `ps` they are `node … script-process.js` under the server's process.

- **How many:** three for each core but one, at least 6 and at most 18, and no more than one for each 96 MB of memory that the server does not need itself (448 MB), but never fewer than 3. They start when they are needed, and an unused one ends after 30 seconds, except the last. One channel computes in at most a third of them, so its scripts wait for each other before they take the place of other channels.
- **Memory:** a process takes about 50 MB when it starts and 120 MB once it has run many scripts, and may grow by the limit for scripts: a quarter of the memory of the container or computer, between 256 and 1,024 MB, or `SCRIPT_MEMORY_LIMIT_MB`. The one that goes over is ended. The limit is for one process, so several large scripts at once can take more than the container has, and scripts that share a process while they wait for calls share its limit. The kernel then ends a script's process before the server.
- **A script that was ended** makes its message an ERROR with the reason, and the log has the line `A process for scripts ended` with `reason` `memory`, `time` or `unexpected`. A process that several scripts shared, because they waited for calls, ends all of them. No queue sends such a message again by itself, because the script may have sent something already: look at what it did, then reprocess it.
- **When to act:** a script that needs the memory needs a higher `SCRIPT_MEMORY_LIMIT_MB` and a container with that much more. `A process for scripts could not be started` means that the machine is out of memory or processes; messages that need a script fail while none can be started.

## A script that hangs the server

No channel script runs in the server any more (above), so this is not expected to happen. The watchdog is still there until #348 is done.


A channel script's time limit does not stop every script. One it does not stop holds the server's main thread: no channel, API request or health check runs. A watchdog thread ends the process when a script is still running 60 seconds past its limit, and the supervisor starts the server again.

- The channel whose script was stuck stays undeployed after the restart, so the same message can't hang the server again. The others come back. The log has a FATAL line from the watchdog naming the channel. The start logs an ERROR, records a `CHANNEL_NOT_REDEPLOYED` ERROR event with the reason, and reports the `channel-redeploy` step as failed, so health is `degraded`.
- To bring the channel back, fix its script and deploy it. A message it had not finished runs again then, if its content is stored. To keep it off without the error at every start, disable the channel instead.
- If the database does not answer within 8 seconds, the server is ended without holding the channel, and the channel comes back with the restart. If the script ends by itself meanwhile, the server runs on and the channel with it.
- The server must run under something that restarts it: `restart: unless-stopped` (the production compose file), Kubernetes, systemd with `Restart=always`. It is ended with SIGKILL (exit code 137).
- A process cannot end itself as PID 1. The image runs [tini](https://github.com/krallin/tini) as PID 1; another image needs `docker run --init`. The server logs a warning at start when it is PID 1.
- A liveness probe that restarts the server sooner than the watchdog does loses the hold, and the same message can hang the server again, up to 3 times, before it ends in ERROR. Give it a failure window longer than twice your longest script timeout plus 70 seconds (reading a script's result has a limit of the same length).
- The watchdog is off from when a debugger port is opened until it is closed or the server restarts: a breakpoint looks like a stuck script. The server logs a warning then, and an ERROR when the watchdog's thread stops, which is started again after 10 seconds.

## A message that is there each time the server dies

Crash recovery runs an interrupted message again. When the process has died 3 times while the same message was run, recovery marks it ERROR instead, raises an alert (`SOURCE_CONNECTOR` when it had not been routed, else `DESTINATION_CONNECTOR`) and logs an ERROR line with its number (D-495). A message on a queue ends in the same way, with an alert and the reason on the message but no line in the log, when its send runs scripts: a JavaScript destination, a Channel Writer, or a response transformer. Find out why the server stops before you reprocess or resend it: look at the log before each stop, and at the memory the message's scripts need.

- A stop with SIGTERM or SIGINT is not counted, also when it has to end by force. An uncaught exception, a kill by the watchdog or for memory, and a power failure are.
- Crash recovery runs a message that was interrupted before alone, so that the channel's other interrupted messages are not counted with it. One that a queue or another channel was working on at that moment is, so more than one can end in ERROR.

## Messages that wait in a channel that answers on receipt

A channel with the response mode "On receipt" answers a sender once its message is stored and processes the messages afterwards, one at a time and in order (D-501).

- **How many wait** is part of the channel's Queued number on the dashboard. There is no limit: a sender that is faster than the channel fills the database, so watch that number, and give a slow destination a queue. In the message browser they are RECEIVED.
- **A stop** lets the message under way end and leaves the rest for the next start. **A pause** stops only the source. **A halt** ends the message under way in ERROR and leaves the rest. To give up what waits, stop the channel and delete the messages.
- Waiting messages run with the configuration that is deployed when they run. The global channel map starts empty at each deploy, and scripts read the source map as it was stored: a date is text there.
- **Before you change the response mode**, pause the channel and wait until its Queued number no longer falls. What still waits when it is deployed with another mode is processed one at a time and in order, but new messages are processed at once and overtake it.
- The alert `The messages that the source has taken are not processed` (`SOURCE_CONNECTOR`), with an ERROR line in the log, means that the database failed a read or a write, or that a stored message cannot be read, as when it cannot be decrypted. The log names the cause. The channel tries the same message again, at most a minute apart, and none behind it runs meanwhile; it does not send again what it sent. If one message cannot be read for good, stop the channel, delete it and start the channel again. Senders are still answered while the database takes their messages.

## Alerts on queues, failures and silence

An alert on errors tells of the first failure of a destination, not of the 5,000 messages that wait an hour later. For a feed that matters, add these on the Alerts page (D-525, D-526):

- **Messages pile up in a queue.** Set how many may wait and for how many minutes, how long the oldest may wait, or both, for a channel or one destination. The queues are read every 30 seconds; the setting **Check queues every (seconds)** changes that. With 200 channels and 100,000 waiting messages one read took about 0.1 seconds, and nothing is read while no alert watches a queue. An ERROR line, `The message queues could not be read for the alerts on them`, means that these alerts are blind until a later check succeeds.
- **Too many messages fail.** Set a number, a percentage of at least so many messages, or both, over up to a day. It is counted in memory: a restart or a deploy starts it again.
- **A started channel receives no messages.** With active hours, only time inside them counts, in the time zone you choose.

Each is sent once until things are back to normal, or again at each re-alert interval if you set one. A stopped channel has no alert on its queues or its silence.

## Alert before a certificate expires

Add an alert with the trigger **A certificate expires soon** (D-661), for every channel or for some. It is sent 30 days before a certificate expires, again 7 days before, and once it has expired: once each, also after a restart, and one alert for all the channels that use the certificate. The text names them and says what to do. A certificate that was replaced begins again.

**Deploy the channels after you replace a certificate.** A channel goes on with the old one until it is deployed again or the server restarts, and this alert no longer tells of the old one, because the store does not have it any more.

- **What it covers:** a certificate of the Certificates page that an enabled connector of a deployed channel uses, a stopped channel too. An alert on every channel also covers the CA that the alert email trusts. Settings that name a certificate through the configuration map count with the value it has now.
- **What it does not:** the PEM text in a TCP/MLLP connector, a certificate that the operating system or `NODE_EXTRA_CA_CERTS` trusts, the certificate of a reverse proxy in front of this server, and the one that a partner's server shows. Where the store holds a chain, only its first certificate counts.
- **A new alert, and one that was changed,** says at once what is already due: for a certificate with 5 days left it sends one alert, not two.
- **One that did not arrive** is sent again at a check at least half an hour later, until it does. Each action counts by itself: an email that arrived is not repeated for a webhook that did not. Until then the alert is marked **Not delivered**, and each failure is an event.
- **Checked** when the channels are deployed at a start, and every hour. An ERROR line, `The certificates could not be checked for the alerts on them`, means that these alerts are blind until a later check succeeds.
- In a webhook, `${link}` opens the Certificates page, and `${dedupKey}` is another for each of the three times, because PagerDuty calls nobody for an incident that is still open. Nothing is sent when it is over, so close the incidents yourself.

## Send an alert to a paging or chat service

Add an action of the type **Webhook** to an alert (D-528). It needs `CONTENT_ENCRYPTION_KEY`, because the URL often is a password in itself. **Service** fills in the body; you can change it.

| Service | URL | Also |
|---|---|---|
| Slack | That of an incoming webhook of a Slack app | |
| Microsoft Teams | That of a flow in the Workflows app that begins with "When a Teams webhook request is received" and posts the card | The connectors of older guides are switched off |
| PagerDuty | `https://events.pagerduty.com/v2/enqueue` | **Key**: the integration key of a service with the Events API v2 |
| A program of your own | Any but a loopback or other reserved address | **Headers** for a token, or **Signing secret** |

- **Patient data.** `${summary}` says where a message failed, or what an alert on a queue, a failure rate or a silence found. It holds no text of a message. `${errorMessage}` can, so it works only with **Include the error text** on. Leave that off for a service you have no agreement with for patient data. The names of the alert and the channel are sent too.
- **`${link}`** opens the channel's messages, or for an alert on certificates the Certificates page, at `FRONTEND_URL`, for someone who can reach and sign in to this server.
- **Addresses.** Private networks are allowed. Loopback, link-local and cloud metadata addresses are refused. An address in the URL is checked when you save, and a name each time an alert is sent, so check a new webhook with a first alert. For a service on the same machine, use its LAN address: its name often leads to a loopback one. A redirect is not followed. A certificate that the Node runtime does not trust is refused; add the CA with `NODE_EXTRA_CA_CERTS`. Behind a proxy (`NODE_USE_ENV_PROXY`) the check sees only the proxy's address: write a proxy on this machine as `127.0.0.1`, because the name `localhost` is refused.
- **Secrets.** The URL, header values, key and signing secret are stored encrypted and never shown again, also not in a backup. A saved one stays when you leave its field empty, but only while the scheme, host and port stay the same. After a change of `CONTENT_ENCRYPTION_KEY` enter them again: until then each alert ends in the mark **Not delivered**, which says so.
- **Second copies.** One that the service took and did not answer in time is sent again. PagerDuty puts alerts with the same `${dedupKey}` together, which is the same for one alert and channel, or for one alert and one of the three times that it tells of a certificate.

An alert on a queue, a failure rate or a silence can also send when it is over: turn on **Also send when it is over** (D-529). The request has the same body, with `${event}` as `resolve` in place of `trigger` and the same `${dedupKey}`. The body for PagerDuty uses both, so the incident closes by itself. A body without `${event}` reads the same both times. Nothing is sent, and the incident stays open until someone closes it, when:

- the server restarted after the alert was sent
- the alert was changed or switched off meanwhile
- a destination was removed while messages waited for it: nobody sent them
- the channel was stopped or undeployed and not started again.

A silence is over when the channel receives a message, not when it starts. A failure rate is over only when messages came and few enough of them failed, also when they are too few for an alert. After a start or a deploy that is known only once a whole window has passed.

When the trouble comes back before the service took the message that it is over, that message is not sent. When it comes back later, the service hears of it with the next alert, once the re-alert interval since the last one has passed. **Max Alerts** counts from the start again each time such an alert is over, so it limits the alerts of one incident and never keeps the next one quiet.

To check who sent a request, enter a signing secret: `whsec_` and then the output of `openssl rand -base64 32`. Each request then has `webhook-id`, `webhook-timestamp` and `webhook-signature` by the [Standard Webhooks](https://www.standardwebhooks.com/) scheme, for which there are libraries in most languages. Check the raw body, refuse an old timestamp, and leave out an id you have seen.

## When an alert does not arrive

Each action of an alert is sent by itself, so a mail server that is away does not hold up the others. A try that has not ended after 30 seconds counts as failed. A failed one is tried again after 10 seconds, 1 minute and 5 minutes, by the action and the mail server settings as they are then; switching the alert off or removing the action ends it. It is not tried again when the mail server refused the message for good or only some of its recipients, when a recipient cannot be read as an address, when a webhook's receiver answers with a redirect or a 4xx status other than 408, 425 and 429, when the alert would go into the channel it is about, or when a target channel did not finish in 30 seconds and may already have it (D-527).

An email to a slow mail server goes on until the next try, which ends it. When the mail server takes it before then, the alert was delivered and is not sent again. One that takes longer can get the alert more than once.

After the last try the alert has the mark **Not delivered** on the Alerts page, with the time and the cause, and the action has it in the editor. The mark goes when that action delivers again or is changed. The server also writes an `ALERT_DELIVERY_FAILED` event, with the recipients, the target channel or the host of the webhook, and an ERROR line, `An alert was not delivered`. When only the message that the alert is over did not arrive, the cause says so, and `cleared` is `true` in the event and the line. Each earlier try that failed is a WARN line, `An alert was not delivered yet: it is tried again`. Both lines are written at once, also when the database is away and the event and the mark come later or not at all. Watch for the ERROR line with whatever reads your logs: a mail server that is down cannot tell you so by email. None of these holds the text of the alert, which can hold patient data.

A server that stops gives a try under way 5 seconds, tries nothing again, and records what did not arrive in the same way. After a crash the next start does that. The alert is not sent again, because its text is not kept.

## A send to another channel that a server stop interrupts

A CHANNEL destination waits for its target channel's whole pipeline, unless the target answers on receipt. A stop in between leaves the sender's destination RECEIVED (or PENDING on its queue) and the target's message open. At the next start the target's crash recovery runs its message, and the sender's send finds what the target recorded and does not make a second message (D-403):

- The log has an INFO line, `A send to another channel that a server stop interrupted had been delivered there; it is not sent again`, naming the sending message and destination and the target's message. The destination reads SENT with `messageId=<n>`, or ERROR when the target failed that message and its response mode reports that (D-480): reprocess it in the target.
- The send waits, at most 5 minutes, while the target channel runs the message. A target that takes longer does not get the message twice (D-506): the sender's destination goes back on its queue and looks again later, or ends in ERROR when it has no queue or has used up its retries. Both say `Target channel <id> has not finished message <n>, which an earlier send of this message made there, so it was not sent a second time`. Open that message in the target. If nothing works on it, deploy the target again: its crash recovery runs it, and the sender's queue goes on. If that leaves it open too, the log says why (`An unfinished message could not be run and was left as it was`), as when its content cannot be decrypted. Then stop the target, delete the message there and start the target again: the sender's queue finds it gone and sends the message again. A sender whose target is not started yet sends again, as before: give it a dependency on the target, so the target starts first.
- An ERROR line, `Could not read or remove what the target channel recorded for a send`, means the database failed that read or delete. The send went ahead, so the target may hold the message twice.
- An ERROR line, `Could not read how many channels a message has passed through`, means the database failed the read of its source map, or the map is damaged. The send went ahead, and the message's hops are counted from the start, so a routing loop ends that much later (D-433). A JavaScript destination's send from the queue or in recovery can log it too, since its script can hand the message on.
- Not covered: a `routeMessage` call in a script, a target that splits HL7 batches, and a target whose storage mode keeps no raw content. Those are sent again after a stop, as before.

---

## Metrics (`/metrics`, Prometheus)

The server exposes Prometheus metrics at **`/metrics`**: Node's process metrics, the HTTP requests (`http_request_duration_seconds`, `http_requests_total`, by method, route and status code), and these, which have no labels:

| Metric | Type | Value |
|---|---|---|
| `galvanigraph_deployed_channels` | Gauge | Deployed channels, when read |
| `galvanigraph_started_channels` | Gauge | Deployed channels that are started, when read |
| `galvanigraph_messages_processed_total` | Counter | Messages the pipeline finished since the server started, on every channel: delivered, put on a queue, filtered, or recorded with an error, by crash recovery too. A message the store refused on receipt is not counted |
| `galvanigraph_db_pool_total` | Gauge | Connections the server's database pool holds, idle ones and ones still connecting included, when read. The job queue has a pool of its own, which is not in it |
| `galvanigraph_db_pool_idle` | Gauge | Idle connections of that pool, when read |

A request's `route` label is the route's pattern, such as `/api/v1/channels/:id`, never the path that was asked for. A request that was answered before it reached a route has the label `unmatched`; its status code tells the cases apart. That is an unknown path, a method the path does not have, a file of `/api-docs`, and anything refused earlier, such as a caller with no valid sign-in (401) or one who must change their password first (403), a rate limit (429), a body that cannot be read (400, 413) or a database that cannot be reached to check the sign-in (503). With `LOG_LEVEL` at `info` or `debug`, the request log has the path of each one.

**Access control — auth-gated by default.** `/metrics` requires authentication and the
`system:info` permission **unless** `METRICS_PUBLIC=true` is set. Only set
`METRICS_PUBLIC=true` when the endpoint is reachable solely by a **network-isolated**
scraper.

Defense in depth: the shipped `docker/nginx/default.conf` additionally restricts
`/metrics` at the proxy to loopback and the Docker bridge ranges (`127.0.0.1`,
`10.0.0.0/8`, `172.16.0.0/12`) and denies everything else. Keep that allow-list tight; do
not expose metrics to the public internet (they leak operational detail).

Scrape config sketch (when `METRICS_PUBLIC=true` on an internal network):

```yaml
scrape_configs:
  - job_name: galvanigraph
    metrics_path: /metrics
    static_configs:
      - targets: ['galvanigraph-server:3000']
```

If you keep `/metrics` auth-gated instead, configure the scraper with a bearer token for
a `system:info`-capable user.

---

## Logging

Logging uses **Pino** (`pino` + `pino-http`). Human-readable via `pino-pretty` in dev,
structured JSON in production.

| Variable | Values | Default | Notes |
|----------|--------|---------|-------|
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` | `info` (`debug` in dev `.env`) | Set `info` or `warn` in prod; `debug` is verbose. |
| `LOG_HTTP_HEADERS` | `true` / `false` | `false` | See caveat below. |

Health and metrics requests (`/health`, `/health/live`, `/health/ready`, `/metrics`) are
not logged, so probe traffic won't drown your logs.

Each request's line is written at `info`, except one answered 500 (`INTERNAL` "Internal server error", or `CONFIG_ERROR`): that line is written at `error` and carries the cause in `err` (its message, name and stack, and the `statement` of a failed database statement, never its values), so at `warn` every such answer still leaves a line with its `requestId`. When the client had already gone (a proxy timed out), the cause is a separate `error` line, "Request failed after its client had gone". A controller that logs its own failure line keeps it, beside the request's.

### `LOG_HTTP_HEADERS` caveat

When `false` (the default), request logs include only `id`, `method`, and `url` for the
request and `statusCode` for the response — minimal and safe. The logged `url` is the path
plus the names of its query parameters, never their values: `/api/v1/channels/<id>/messages?contentSearch=12345&limit=25`
is logged as `/api/v1/channels/<id>/messages?contentSearch&limit`, because search terms are
usually patient identifiers. A part with no `=` (`?MRN123456`) or a name that isn't a plain
parameter name (a letter, then up to 63 letters, digits, `_`, `.`, `-`, `[` or `]`) is logged
as `<redacted>`. This holds with either setting. Setting `LOG_HTTP_HEADERS=true`
logs **full inbound request headers**, which is verbose and can capture sensitive material
(the `authorization`/`cookie`/`set-cookie` headers and known secret fields are redacted by
the logger, but custom headers and the `referer` URL are not). **Keep it `false` in production**; enable it only
transiently for debugging, and never ship it on in an environment handling PHI.

### nginx logs

The web container's nginx (`docker/nginx/default.conf`) writes its access log in its own
`no_query` format: client address, time, method, path, protocol, status, size and user agent,
with no query string and no referer. Its error log can't be reformatted: when the API is
unreachable (a 502), nginx's error line quotes the full request line and upstream URL, query
string included. Treat the web container's error output like the server log.

### PHI in logs

Never log message content. The application avoids logging PHI and credentials (a failed database statement is logged without its parameters, D-347; a DICOM image by a hash of its file name, D-386); if you add
logging in forks, keep PHI and secrets out of log lines — logs are generally less protected
than the database. What channel scripts write with `logger` is stored with the message. It goes
to the server log (`component: "channel-script"`) only while **Log what channel scripts write**
is on in the settings; it is off by default, because a script's text can hold PHI (D-387). Turn it
on to look for something and off again, or where the log is protected as PHI is. Off again, the
Server Log page no longer shows those lines; what has been collected from the output stays where
it is. `LOG_LEVEL` applies to them as to every line, and a line keeps its first 1,000 characters.

---

## Resource Sizing (starting points)

GalvaniGraph is currently a **single-instance** deployment (no horizontal clustering yet).
There are no hard, benchmarked numbers for every workload — start here and adjust from the
`/health` memory stats and `/metrics` under your real load. See
[`docs/ops/throughput-benchmark.md`](throughput-benchmark.md) for a measured baseline and
how to reproduce it on your hardware.

| Component | Small / dev | Production starting point | Scale driver |
|-----------|-------------|---------------------------|--------------|
| **Server (Node, with its script processes)** | 0.5 vCPU / 1 GB | 2 vCPU / 2–4 GB | Message rate, script complexity, connector count |
| **Postgres** | 1 vCPU / 1 GB | 2–4 vCPU / 4–8 GB + fast SSD | Message volume + retention; this is usually the bottleneck |
| **Disk (Postgres)** | a few GB | Size for retention: (msgs/day × avg message size × retention days) × ~2–3 | Message storage mode + pruning policy |

Levers that dominate resource use:

- **Message storage mode** (per channel): `PRODUCTION`/`DEVELOPMENT` store full content;
  `METADATA`/`RAW`/`DISABLED` store less. Storing less content cuts DB size and I/O
  dramatically.
- **Data pruning** — enable per-channel pruning (`pruningEnabled` + `pruningMaxAgeDays`)
  and run the pruner so message tables don't grow unbounded. See
  [`docs/ops/backup-restore.md`](backup-restore.md) for the operational data lifecycle.
- **Script timeout** (`scriptTimeoutSeconds`, default 30) bounds CPU per message in the
  sandbox, and `SCRIPT_MEMORY_LIMIT_MB` the memory of a script
  ([above](#scripts-run-in-processes-of-their-own)).
- **Node heap** — watch `memory.heapUsed` from `/health` (the server's own, without its script processes); raise the container limit /
  `--max-old-space-size` if you run large batches or DICOM (100 MB+ objects).

Because it's single-instance, plan a maintenance window for restarts/upgrades rather than
relying on rolling deploys (see [`docs/ops/upgrade.md`](upgrade.md)).
