# Migration scenario suite

Can an operator who runs Mirth Connect in production move their channels here, rewriting only the scripts, and run them? This suite answers that with a number. Each scenario imports a Mirth Connect 4.5 channel export (or a full server backup), deploys it on a real server with a real Postgres database, sends real messages through real connectors to real partner systems, and checks what arrived.

The score is the weighted share of scenarios that pass. Weight 3 means most production integrations need it, 2 common, 1 occasional. The weights and scenarios are in [`e2e/scenarios/manifest.json`](../../e2e/scenarios/manifest.json).

## Running it

```bash
docker compose -f docker/docker-compose.yml --profile test up -d --wait sftp-test mail-test mysql-test
```

`--wait` matters for MySQL: its health check is also the first login of the suite's user. Until that user has logged in once over TLS, MySQL refuses the plain login of the suite's own client, and S15 and a harness check fail with `Server requested authentication using caching_sha2_password`. A MySQL container started in another way needs one such login first.

S34 needs Microsoft SQL Server, which starts only for someone who accepts [Microsoft's licence](https://go.microsoft.com/fwlink/?LinkId=746388) with `MSSQL_ACCEPT_EULA=Y` (D-588). It takes about 2 GB of memory. Without it S34 fails, and the others are not affected.

```bash
MSSQL_ACCEPT_EULA=Y docker compose -f docker/docker-compose.yml --profile test-sqlserver up -d --wait sqlserver-test
```

```bash
SCENARIO_DATABASE_URL=postgresql://<user>:<password>@localhost:5432/galvanigraph_scenarios_test pnpm test:scenarios
```

`pnpm test:scenarios` drops and recreates that database (it must end in `_test`), migrates and seeds it, starts its own server on port 3100, runs [`playwright.scenarios.config.ts`](../../playwright.scenarios.config.ts) and prints the score. It writes `tmp/feature-climb/score.json` and the Playwright report `tmp/feature-climb/results.json`. Pass `--no-reset` to keep the database, and extra Playwright arguments after `--`. File Reader scenarios drop their files under `galvanigraph-scenarios/files` in the system temp folder, which the suite's server gets as `FILE_CONNECTOR_ROOTS`: File connectors may not use the repository, which is the server's install (D-315).

The suite runs the server from source, but the packages the server uses (engine, connectors and the core ones) as `pnpm build` left them, so build first.

The server's log at level `warn` is part of the run's output, on lines that start with `[WebServer]`. When a request of a scenario is refused or fails, look there for the cause, such as `Audit record failed; refusing the request` or `Failed to deploy channel`. Some answers log nothing at that level: a 401 because the database could not be reached, and some 500s (#473). Lines that every run has: the default admin password, `Failed to deploy channel` for the disabled channel of S24, `Failed to send alert email`, `MLLP destination cannot be reached` in S06, `pgboss error` on a busy host, `Invalid vr type`, and an `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL` when the server is ended. The lines hold the host's name and paths; take those out before you paste them in an issue.

## How it is built

- `e2e/scenarios/support/mirth-xml.ts` writes exports in the shape Mirth Connect 4.5 produces. The element names, property classes and nesting follow a real 4.5 server backup, including Mirth's own default scripts. The scripts a scenario adds are the production ones rewritten for GalvaniGraph's scripting API (`msg.get`/`msg.set`, `$c`, `$gc`, `rawData`, `destinationSet`, `routeMessage`), as an operator rewrites them when moving: GalvaniGraph is Mirth-like and does not run E4X or Mirth's script APIs (D-244). The import makes a draft of every script, these too, and a channel with a draft cannot run (D-532). So `importAndDeploy` in `support/api.ts` does what that operator does: it puts the rewritten script in place of the draft, accepts it, and enables the channel if its drafts were all that kept it off. S36 is the scenario about the drafts themselves: its scripts are as Mirth has them, and it accepts what the import made of them, unchanged. What the import must carry is everything else: connectors, queues, routing, response settings, metadata columns and code template libraries.
- Partner systems are real sockets and servers: MLLP and HTTP sinks in `support/net.ts`, a `partner` schema in the scenario database, and the SFTP, GreenMail, MySQL and SQL Server test containers.
- A busy host should not fail a scenario. Every wait of the suite's own (`expect.poll`, a request, a reply from a listener, a connection to a partner) is 60 s and a scenario has 120 s, the integration suite's limits; give no wait a time of its own, and assert a setting, not how fast something happens. The suite's server has 30 s, not the defaults of 2 s and 5 s, to write an audit record and to connect to its database: it answers later, and still refuses what it could not record. No request is retried (D-374).
- `harness.scenario.ts` checks each partner helper but the one of SQL Server, which only S34 uses, against a real counterpart and builds one channel natively through this product's API. It is not scored. If it fails, a scenario failure may be a harness fault, so fix the harness before reading the score.

## Rules for changing the suite

The suite is frozen once its baseline is approved. Changing a scenario, its pass condition or its weight resets the baseline. A scenario must not pass because its test was weakened, because a fixture is shaped like something no Mirth server exports, or because a stub stands in for a connector.
