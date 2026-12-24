# Roadmap

> What's planned. What's done lives in git history and the merged pull requests.
> This is a living document. Check items off as they ship, add items as they emerge.

---

## Vision

Mirthless is not a Mirth Connect clone. It's a **modern, open-source healthcare integration platform** built from scratch for Node.js. Everything Connect charges for in Gold/Platinum tiers ships free. The architecture is designed for decades, not a release cycle.

**Core principles:**
- Open source forever — no paywall tiers, no proprietary extensions
- Developer experience as a competitive moat — TypeScript, Monaco, hot reload, debugging
- Healthcare-first but not healthcare-only — the engine is a general message router
- Community-driven ecosystem — npm-based plugins, shared channel templates

## Direction

Michael's direction of 2026-12-22 (D-519):

- **Who we win first:** teams on Mirth, OIE and BridgeLink; teams on Rhapsody after them.
- **When we release:** not for a good while. Many rounds of building and fixing come first, and release work (#340, #341) waits.
- **Mirth scripts:** the import may turn them into draft GalvaniGraph scripts, with the channel off until a person accepts them. Mirth's old syntax still never runs here.

What is built, in this order:

1. The transformer steps Mirth's own editor makes: Mapper, Message Builder and Iterator (#800, #801).
2. Contain a bad script (#402, #348): done 2026-12-23.
3. Script helpers (#343) and the draft conversion of Mirth scripts (#819): built (D-530 to D-534).
4. Whole-channel tests and replay (#345). Cases saved with a channel, and run in the editor and over the API with a JUnit report, are in (D-603 to D-606), and so is the comparison of stored messages with the deployed version (D-607). A case made from a stored message, and messages that Mirth stored (#926), are not.
5. Alerts (#338, #336).
6. SQL Server (#833): done 2026-12-23.
7. HTTP (#861): done 2026-12-23.
8. Channels in Git (#337, #346).
9. Hospital sign-in (#140, #148, #142).
10. The HL7 viewer (#351) and metadata columns (#831): both done 2026-12-23.

---

## v1.0 — Production Ready

The foundation. A single-server deployment that can replace Mirth Connect for common HL7v2/FHIR/HTTP integration workflows.

What already ships is listed, with the tests that prove it, in [What GalvaniGraph can do](../user/capabilities.md). This roadmap lists only work still to do; each open item below is the plan of a row there (D-279).

### Mirth migration suite

> `pnpm test:scenarios` (D-237, `docs/testing/migration-scenarios.md`) scores 65/65, all 28 scenarios, on 2026-11-25, with S06's and S11's conditions made independent of the host's speed (D-374). It scored the same on 2026-11-15, with S28 (File Reader after-processing action, #178) and S29 (DICOM router, #171) added that day. It scored 55/60 on 2026-11-13; the three gaps that failed then were decided in [`docs/design/17-remaining-migration-gaps.md`](../design/17-remaining-migration-gaps.md) and built as S15, S19 and S20 below.

- [x] **S15** Database Reader and Writer talk to MySQL as well as PostgreSQL (D-259). Oracle is still open under [1] below.
- [x] **S19** Delimited data is an array of row objects keyed by column name (D-257). Not yet: fixed-width columns, Process Batch per row. The source transformer edits the settings (2026-11-14).
- [x] **S20** X12 data type on the HL7 path API (D-258). Not yet: envelope validation, 999/TA1 acknowledgements, X12 batch splitting.
- [x] S08, S09, S11, S12, S14, S16, S17, S18, S21, S26 pass since 2026-11-13 (D-250 to D-255).
- [ ] Editor controls for what the engine now supports: a destination `template`, TCP frame bytes.

### Connector Parity Gaps vs Mirth/OIE 4.6.0

> Full analysis + fix specs + migration matrix: [`docs/design/12-connector-parity-gap-analysis.md`](../design/12-connector-parity-gap-analysis.md).
> The connectors above exist but several are **partial** — these gaps block whole classes of channel migration. Ranked by channels unblocked, not effort.

- [ ] **[1] Multi-vendor Database connector** — Oracle (`oracledb`) behind the pool interface, + JS mode. 🔴 Oracle DB channels **cannot migrate** (they refuse to deploy and say so). PostgreSQL and MySQL/MariaDB done 2026-11-13 (D-259), SQL Server 2026-12-23 (D-588, D-592, #833), both also for `dbQuery` (D-591, D-660); the Database Reader and Writer forms pick the database type, and Test Connection uses the connector's own driver (2026-11-14).
- [ ] **[2] File scheme abstraction** — FTP/FTPS, SMB, S3; fold standalone SFTP in as a scheme. 🔴 Local-disk-only today.
- [x] **[3] Configurable TCP framing + Basic mode** — `frameStart`/`frameEnd` hex bytes on TCP listeners and senders, imported from Mirth (2026-11-13, D-253). No form field yet.
- [x] **[4] Surface hidden runtime options in forms** — surfaced TCP responseMode/charset/maxFrameBytes/acquireTimeoutMs, HTTP-source errorStatusCode/maxBodyBytes, SMTP requireTLS (2026-07-15). TCP TLS deferred to the rank-8 cert-resolver work (not surfacing-only); HTTP inbound auth folded into rank 5. 🟡 cheapest wins.
- [x] **[5] HTTP outbound Digest auth + form controls** — Basic auth, query parameters and per-message `${}` in the URL, headers and parameters work since 2026-11-13 (D-252), as does configuration map `${}` at deploy and a destination `template` (D-246). The form fields are there since D-651, and Digest auth both ways since D-652. 🟡
- [ ] **[6] Web Service / SOAP connector** (source + dispatcher) — 🔴 blocks brownfield SOAP hospital installs.
- [ ] **[7] Document Writer** (PDF/RTF destination) — 🟡 no workaround for rendered clinical docs.
- [ ] **[8] DICOM TLS** (cert/key/trust, in #350) — 🟡 secured PACS. (Assoc-rejection bug already fixed, D-181.)
- [x] **[9] SMTP multi-attachment** — config-driven attachments array (filename/mimeType/content, `${msg}` substitution) alongside the `attachContent` body attachment; dispatcher + registry + web form + tests.
- [ ] **[10] Binary data type** across TCP/HTTP — 🟡 imaging/PDF/non-text feeds. HTTP carries them both ways as base64, by content type or a switch (D-334, D-585). Not yet: TCP.
- [ ] **[11] JMS connector** — 🟡 defer unless a customer needs it.
- [ ] **[12] WebDAV File scheme** — 🟢 rare; do last alongside File schemes.

### Non-Connector Parity Gaps vs Mirth/OIE 4.6.0

> Full analysis: [`docs/design/13-non-connector-gap-analysis.md`](../design/13-non-connector-gap-analysis.md).
> Core lifecycle/alerts/monitoring are at parity or ahead. Gaps cluster in data types, scripting API, and a few "half-built" engine features (schema exists, runtime doesn't use it). Ranked by impact, not effort.

- [ ] **[N1] NCPDP serializer** (+ enum entry) — 🔴 blocks pharmacy channels. X12 done 2026-11-13 (D-258).
- [ ] **[N2] Finish declared-but-pass-through datatypes** — HL7v3, DICOM→XML. 🔴 `msg` mapping impossible on them today. Delimited done 2026-11-13 (D-257).
- [x] **[N3] Fix `$gc` map-shortcut collision** (means configMap; Mirth = globalChannelMap) + add `$cfg`/`$c`/`$co`/`$s` — 🔴 silent-wrong-map footgun for ported scripts.
- [ ] **[N4] Message search operators** — regex, error, send-attempt filters. 🔴 daily-use triage gap. Metadata-column equality search is in the API (2026-11-12) and in the message browser (2026-12-23).
- [x] **[N5] Custom metadata columns: editor and message browser UI** — defined in the channel editor, shown, sorted by and searched by in the message browser (2026-12-23, #831, D-579). The engine and the API had them since 2026-11-12 (D-240).
- [x] **[N6] Dependency-ordered deploy** (topological sort in `autoDeployChannels`) — 🔴 graph stored/validated but not applied; channel can start before its dependency.
- [ ] **[N7] Destination-queue threading** (threadCount/groupBy/rotate) — 🔴 throughput/ordering at volume. Thread count and rotate controls removed from the UI until built; `waitForPrevious` chains now work (D-189).
- [ ] **[N8] Pruner archiver + content/metadata-day split** — 🟡 `pruningArchiveEnabled` flag has no archiver (half-built); HIPAA retention.
- [ ] **[N9] JS API breadth** — helpers GalvaniGraph's own API lacks: attachments (dates came with D-530). Not a port of Mirth's userutil objects (D-244). 🟡
- [ ] **[N10] Per-connector connection monitoring** (Mirth dashboardstatus) + per-channel Prometheus labels — 🔴 ops triage visibility.
- [ ] **[N11] Iterator transformer step** (+ XSLT / External Script) — 🟡 repeating-segment mapping UX. A Mirth Iterator runs after import as a script with a loop (D-523); a step of its own with an editor is what is left.
- [x] **[N12] Code-template per-channel library scoping: editor control** — the engine, API, backup and Mirth import scope libraries to channels (2026-11-12, D-249); the library dialog of the Code Templates page sets the scope since #266.
- [x] **[N13] Custom RBAC roles** (roles as permission sets vs 4 fixed), shipped in #265 (#280, #281 and the Roles screen) — 🟡 "dev who can't deploy to prod".
- [x] **Channel-scoped permissions**, shipped in #266 as access by channel group (D-310, D-311). Scope is not a boundary for channel code; see [access control](../user/access-control.md).
- [ ] **[N14] Export completeness** (templates/deps/groups/tags + set export) — 🟡
- [ ] **[N15] Alert per-connector scope** — 🟡 an alert chooses channels and stages (D-497), not one destination of a channel.
- [ ] **[DECIDE] Extension/plugin platform** — 🔴 strategic: Mirth's third-party plugin loader has no equivalent. Decide curated-built-in vs a modern manifest-based SPI. Not a scheduled task until decided.

### Beyond-Mirth Horizon (vs the broader integration landscape)

> Full analysis + pursue/consider/partner/non-goal calls: [`docs/design/14-beyond-mirth-competitive-gaps.md`](../design/14-beyond-mirth-competitive-gaps.md).
> These are **platform expansions beyond Mirth** (Mirth lacks most of them too), NOT parity gaps. A strategy menu, not a defect list — act only after the doc 12/13 blockers clear. Top PURSUE picks:

- [x] **[B1] Silent-interface / SLA / heartbeat alerting** — 🟢 "no message in N min" (NO_MESSAGES trigger, D-192; in active hours, D-526) + queue-depth and error-rate thresholds (D-525). Deadliest failure mode.
- [ ] **[B2] HA / clustering / automatic failover** — 🟢 genuine production gap; multi-node today duplicates inbound on singleton sources.
- [ ] **[B3] Keyed partitioning / per-key ordering + scale** — 🟢 per-patient order + horizontal scale; the real fix for doc 13 N7 (dead threadCount/groupBy).
- [ ] **[B4] End-to-end lineage + OpenTelemetry tracing** — 🟢 cross-channel message journeys.
- [x] **[B5] Interface test framework** — 🟢 assertion-based per-channel regression in CI; on-brand with testing mandate.
- [ ] **[B6] Environment promotion / config-as-code** — 🟢 formalize JSON export into dev→test→prod.
- [ ] **[B7] FHIR-native transform + IG/US-Core validation (in-pipeline) + HL7v2→FHIR mapping templates** — 🟢 biggest strategic direction; engine work, not becoming a FHIR server.
- [ ] **[B8] AI-assisted mapping + first-class LLM step** — 🟢 modern differentiator; PHI governance required for runtime use.
- [ ] **[B9] EIP primitives**: aggregator (on Collections), wire-tap, dead-letter queue — 🟢 engine-native.
- [ ] **[B10] OAuth2 credential vault** (handshake + auto token refresh) — 🟢 enables FHIR/SMART direction. Client credentials on an HTTP destination are in (D-653); open are one credential for several channels, a signed assertion (SMART backend services), the FHIR destination, and a login at an HTTP proxy.
- [ ] **[PARTNER] EMPI, terminology hosting, TEFCA/QHIN, Temporal, Debezium/CDC** — 🔗 integrate best-of-breed, don't rebuild. (Kafka moved to V15, D-261.)
- [ ] **[NON-GOAL] FHIR datastore, API gateway, SaaS marketplace, dev portal, streaming internals** — ⛔ front/beside a real tool.
- [ ] **[DECIDE] Multi-tenancy (SaaS vs on-prem), low-code visual canvas, how far up the FHIR-server stack** — business/identity calls, not engineering.

### Voice of the user (what users of every engine complain about and ask for)

> 865 complaints, requests and wishes from Mirth, OIE, BridgeLink, commercial engines and open-source tools, in 160 ranked themes: [`docs/design/18-voice-of-the-user.md`](../design/18-voice-of-the-user.md), full ranking in [`docs/research/voice-of-user/ranking.md`](../research/voice-of-user/ranking.md). Judged against D-260. Recommended order, each line naming doc 18 theme IDs (several overlap B1 to B10 and N4 to N13 above):

- [ ] **[V1]** Channel-health alerts (queue depth, error rate, schedule-aware silence: done, D-525, D-526), webhook alert action (done, D-528, D-529), error triage view (MON1, MON2, MON7)
- [ ] **[V2]** Git and CI/CD for channels, revision diff and restore, environment promotion, env-sourced config (OPS1 to OPS4): #337, #346, after #334. Env-sourced config has no issue
- [ ] **[V3]** Channel tests in CI, live sample-message editing, step-through debugger (TEST2, TEST4, TEST1): #345
- [ ] **[V4]** SSO, LDAP and MFA; configurable password policy (SEC3, SEC5): #140 to #143, #148, #209, #210, #362, #905. Sign-in by OpenID Connect is in, also for accounts without a password (D-633, D-634); requiring it and SAML are not. Custom roles (SEC2) shipped in #265
- [ ] **[V5]** Dependency/CVE process, SBOM, outside pen test (SEC1, LIC6, SEC12): #341
- [ ] **[V6]** Free active-active HA (HA1, = B2): notes in #308, with #312 a requirement
- [ ] **[V7]** Upgrade safety: migration tests per release, published Node LTS policy (UPG2, UPG1): #340, #363
- [x] **[V8]** Standard helper library, repeating-segment iteration (SCR4, SCR5): #343, D-530
- [ ] **[V8]** One page on maps and the message model (SCR8)
- [ ] **[V9]** Dead-letter queue (REC5), and a resend to a destination that does not queue: #940. Reprocess by filter with guardrails (REC1, #339) is done (D-680)
- [ ] **[V10]** Conformance-profile validation (DT3). Decided against: a list of warnings for malformed input (#189, D-691). The corpus and random messages that prove HL7 fidelity (DT1, #344, D-657), hex escapes (#194), line breaks and explicit nulls (#190, #191, D-658) are done. The HL7 viewer with field names (UI11, #351) and comparing two stages (#834) are done (D-578, D-646)
- [x] **[V11]** HTTP connector flexibility, OAuth2 with token refresh (CON4, CON5): #861. Done in #342: status and headers of answers both ways, several methods, repeated parameters and headers, binary bodies. Done in #861: multipart forms, form fields, Digest, OAuth2 client credentials (D-653; without SMART backend services and the FHIR destination), repeated headers in `httpFetch` (D-654)
- [ ] **[V12]** FHIR source, bundles and validation; maintained v2-to-FHIR maps (FHIR1, FHIR2, = B7): #349
- [ ] **[V13]** Docs site, recipe gallery, generated channel docs, guided first channel (DOC1, DOC3, UI13, UI3): docs cleanup is #193, the rest has no issue
- [ ] **[V14]** Complete OpenAPI and generated clients, MCP server, AI-assisted mapping (API1, AI2, AI1): #347
- [x] **[V15]** Kafka and AMQP (RabbitMQ) source and destination connectors on maintained Node clients; no broker of our own (CON10, D-261) — shipped 2026-11-14 (D-265, D-266)
  - [x] A message the store always rejects (e.g. a NUL byte in a text column) blocks its queue or topic for good: no alert, retry cap or dead-letter — after `maxStoreAttempts` the channel stops and alerts, message kept (D-271, #86)
  - [x] Both sources decode the payload with `toString('utf8')`, which corrupts a non-UTF-8 payload — `charset` setting, invalid UTF-8 flagged (D-270, #87)
  - [ ] No timeout of ours on joining the Kafka group (`kafka-receiver.ts` `onStart` and the rejoin in `run`)
  - [ ] A Kafka halt during a rejoin, then a restart, can orphan the consumer that rejoin opens
  - [ ] An empty AMQP username connects as guest/guest (amqplib's default) instead of failing validation
  - [ ] The broker list pattern rejects bracketed IPv6 (`[::1]:9092`)
  - [x] The real-broker suite (`connector-queue.itest.ts`) is skipped in CI, and TLS has not been run against a real broker — CI job `connector-integration` runs every connector `*.itest.ts` and fails on a missing service; AMQPS runs against RabbitMQ (D-274, gh-88)
  - [ ] Kafka over TLS has no automated test against a real broker (only AMQPS has); writing records was tried by hand: #151
- [ ] **[DECIDE]** npm packages in the sandbox? (doc 18, open decisions)

### Remaining for v1.0
- [x] ~~Data type serialization — XML/JSON/HL7v2 parsed `msg` object in sandbox~~
- [x] ~~Inbound data validation — reject malformed messages at source connector~~
- [x] ~~Dashboard: replace polling with WebSocket-driven query invalidation~~
- [x] ~~Example channels seeded (10 channels in Examples group)~~
- [x] ~~Connection testing — "Test Connection" button per connector type~~
- [x] ~~Load testing — throughput benchmarks with realistic message volumes~~ (3-hour soak, 1.08M messages, 0 lost: `docs/ops/soak-test.md`, 2026-10-09)
- [ ] E2E test suite refresh — 19 specs may need updates after recent UI changes (`message-flow.spec.ts` rewritten to assert real delivery, 2026-10-08)
- [x] ~~Deep code review and fixes~~ (1 critical, 12 high, 15 medium, 10 low; all fixed 2026-11-11, D-206 to D-222)
- [x] ~~Second deep code review and fixes~~ (1 critical, 4 high, 12 medium, 16 low; fixed 2026-11-11, D-223 to D-236, except the four items below)
- [ ] Apply row limits in the database, not after the fetch: the Database Writer and `dbQuery` read a whole result before cutting it to the limit, so a huge SELECT can still use a lot of memory (needs a cursor; review item L21)
- [ ] Stop copying the global and configuration maps into every script run: the cost of a script grows with the size of those maps (needs lazy map access across the sandbox boundary; review item L22)
- [ ] An overall deadline for one message across all its stages. Each script and each send has its own limit, and a halt now cancels them, but nothing bounds their sum (review item L23)
- [x] ~~Run scripts in processes of their own~~ since 2026-12-23 (#348, D-574): a tight loop in a script no longer blocks the other channels, and one that uses up its memory no longer ends the server
- [x] ~~Mapper transformer steps~~ run, and import from Mirth, since 2026-12-23 (#800, D-520)
- [x] ~~Message Builder transformer steps~~ run, and import from Mirth, since 2026-12-23 (#800, D-522)
- [x] ~~Iterator steps and rules from Mirth~~ run after import, as scripts with a loop, since 2026-12-23 (#800, D-523)
- [ ] Attachment extraction and batch splitting: library code exists, no channel setting reaches it
- [ ] `${originalFilename}` for file and SFTP destinations: needs the source map passed to destinations (D-219)
- [x] ~~Outbound templates of transformers~~ are filled, sent and imported from Mirth, since 2026-12-23 (#801, D-521)
- [ ] Convert a message to the outbound data type without a template. It goes out in the type it came in, where Mirth converts it (#172)
- [ ] Persist alert throttle state, so a restart cannot send an extra alert (D-217)
- [ ] Raise unit coverage of the server (controllers, `engine.ts`) and the web pages toward the 95% aim (D-222)
- [ ] Security review — HIPAA checklist written (`docs/ops/hipaa-security-checklist.md`, 2026-10-09, lists the open gaps); penetration testing not done

---

## v1.1 — Developer Experience

Make writing transformers and debugging channels a joy, not a chore.

- [ ] **Visual pipeline builder** — React Flow drag-drop editor as alternative to tree-table
- [ ] **In-browser script debugging** — V8 Inspector Protocol + Monaco breakpoints
- [ ] **Hot reload for scripts** — edit transformer, see result on next message without redeploy
- [ ] **Test harness in editor** — send test message and see pipeline trace inline. One script at a time is done (D-286); a whole channel, with saved cases, is too (D-603, D-604, D-605); the other tools ranked in `docs/design/19-script-editor-tools.md` are not
- [ ] **Message generator** — create realistic HL7v2/FHIR/JSON test data from templates
- [ ] **Channel diff viewer** — two revisions compared script by script. As raw JSON, side by side, they are already

---

## v1.2 — Operational Excellence

Production monitoring, observability, and operational tooling.

- [ ] **OpenTelemetry tracing** — distributed traces across channels, exportable to Jaeger/Zipkin
- [ ] **Prometheus metrics enhancement** — per-channel throughput, latency percentiles, queue depth
- [ ] **Alert escalation chains** — on-call schedules, PagerDuty/Slack integration
- [ ] **Compliance reporting** — HIPAA audit log export with configurable retention
- [ ] **Channel health scoring** — automated detection of degraded channels (error rate, latency spikes)
- [ ] **Scheduled channel operations** — maintenance windows, automated deploy/start on schedule

---

## v2.0 — Visual Flows

The Node-RED moment. Channels become visual graphs. Non-developers can build integrations.

- [ ] **Flow editor** — React Flow canvas where nodes are connectors, edges are message routes
- [ ] **Node palette** — drag source connectors, transformers, filters, destinations from sidebar
- [ ] **Subflows** — reusable flow fragments (like code template libraries but visual)
- [ ] **Conditional routing** — visual branching based on message content/headers
- [ ] **Error handling nodes** — visual dead-letter queues, retry paths, alert triggers
- [ ] **Flow variables** — visual configuration of channelMap/globalMap without code
- [ ] **Import/export flows** — share flows as JSON, publish to community

This builds ON TOP of the channel model — flows compile down to channels. Power users still have full JavaScript/TypeScript access. Visual flows are sugar, not a replacement.

---

## v2.1 — Ecosystem & Plugins

npm-based plugin system. Third-party connectors, data types, and auth providers.

- [ ] **Runtime plugin discovery** — load `@mirthless/*` npm packages at startup
- [ ] **Plugin manifest** — `mirthless` field in package.json declares connector/datatype/auth
- [ ] **Plugin marketplace** — web registry for community plugins (browse, install, rate)
- [ ] **Custom connector SDK** — documented interface for building new connectors
- [ ] **Custom data type SDK** — parsers + serializers as plugins
- [ ] **Auth provider plugins** — LDAP, OIDC, SAML, OAuth2 as installable packages

---

## v3.0 — Enterprise & Scale

Multi-server clustering and enterprise deployment models.

- [ ] **Horizontal clustering** — multiple Mirthless instances sharing PostgreSQL
- [ ] **Leader election** — Postgres advisory locks for coordination
- [ ] **Message takeover** — reassign channels from failed nodes
- [ ] **Heartbeat monitoring** — detect and recover from node failures
- [ ] **Multi-tenancy** — isolated channel namespaces for managed service model
- [ ] **Helm chart** — one-command Kubernetes deployment
- [ ] **GitOps** — channels as code in git, CI/CD deployment pipeline

---

## Someday / Maybe

Ideas that may become relevant. Not committed to any timeline.

- [ ] WebSocket source connector (bidirectional streaming)
- [ ] Serial connector (legacy lab instruments)
- [ ] IHE profiles (PIX, PDQ, XDS) as plugins
- [ ] ASTM E1394 data type / E1381 transmission mode
- [ ] HL7v3/CDA specialized parsing
- [ ] AI-assisted mapping — LLM suggests field mappings between formats
- [ ] AI error explanation — natural language description of why a message errored
- [ ] AI channel generation — describe integration in English, get a working channel
- [ ] Mobile/tablet-optimized UI
- [ ] Channel template library — community-shared pre-built integrations
- [ ] FHIR Subscription source (R4 SubscriptionTopic)
- [ ] GraphQL API alongside REST
- [ ] Time-travel debugging — replay messages through historical channel configs

---

## Performance Targets

| Metric | Current | Target (v1.0) | Target (v2.0) |
|--------|---------|---------------|---------------|
| Simple message (no transformer) | ~10ms | <10ms | <5ms |
| Message with transformer | ~13ms | <15ms | <8ms |
| Message with 3 destinations | ~30ms | <30ms | <15ms |
| Throughput (messages/sec) | ~500 w/ script, ~23k no-script (in-mem baseline — see [benchmark](../ops/throughput-benchmark.md)) | 1,000+ | 5,000+ |
| Dashboard load | ~150ms | <200ms | <100ms |

---

## Known Issues / Tech Debt

- Drizzle ORM `inArray()` fails silently with bigint columns — raw SQL workaround in place
- `pino-http` error logging shows generic "failed with status code 500" — actual error in service layer
- Channel group is single-select but schema is many-to-many — consider schema migration
- Extension system is static catalog — no runtime plugin loading yet
- A queued delivery that finishes before the pipeline finalizes its message keeps its content until the pruner, even with "remove content on completion" on (safe side of a race)
- `POST /scripts/validate` compiles every script as an async function body, but deploy embeds filter rules in a synchronous function, so a filter rule using `await` validates and then fails to deploy ("await can only be used inside an async function"). No web caller uses the endpoint today; fix it (validate takes the script's kind and compiles a filter rule the way deploy does) before anything does. Found in the PR #101 review.

---

## Competitive Position

| Feature | Mirth Connect (Free) | Mirth Connect (Gold $$) | Mirthless |
|---------|---------------------|------------------------|-----------|
| Channel pipeline | Yes | Yes | Yes |
| RBAC | No | Yes | **Free** |
| MFA, LDAP, SSO | OpenID Connect only | Yes | **Planned (V4)** |
| TLS on TCP/MLLP | No | Yes | **Free** |
| Channel history/diff | No | Yes | **Free history; diff viewer planned (V2)** |
| Cross-channel search | No | Yes ($$) | **Free** |
| Advanced alerting | Basic | Yes | **Basic; planned (V1)** |
| High availability | No | Platinum | **Planned (V6)** |
| TypeScript support | No | No | **Yes** |
| Visual flow editor | No | No | **Planned (v2.0)** |
| Plugin marketplace | No | No | **Planned (v2.1)** |
| Cloud-native (k8s) | No | No | **Planned (v3.0)** |
| AI-assisted mapping | No | No | **Someday** |
