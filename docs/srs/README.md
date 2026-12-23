# GalvaniGraph Software Requirements Specification

## Purpose

GalvaniGraph is a free, open-source healthcare integration engine. It receives messages from clinical and business systems, filters and transforms them, and delivers them to other systems, for hospitals, labs, imaging groups and vendors who build and run their own interfaces. A message it accepts may be a lab result, a medication order or an emergency alert, so it must never be lost, duplicated or corrupted without someone being told. It is the successor to Mirth Connect for the teams who move off it: a Mirth channel imports, and its scripts need edits but never a rewrite of the channel. This SRS is the contract agents and people build toward: a requirement here is the definition of done for the work that meets it. It is allowed to change, and the product's developer, Michael Hobbs, decides what gets in.

The product was named Mirthless and then GalvaniFlow before GalvaniGraph (D-309). Older sources use those names for the same product.

## Scope

- Receive and send messages over healthcare and general protocols: HL7 v2 over TCP/MLLP, HTTP, files and SFTP, databases, DICOM, FHIR, email, Kafka, AMQP, other channels and scripts.
- Parse, filter, transform, route and acknowledge messages in HL7 v2, XML, JSON, delimited, X12, FHIR and raw formats.
- Store every message with its content and status, let people search, resend, export and prune it, and recover it after a crash.
- Build, test, deploy, version and move channels from a browser and over an API.
- Import Mirth Connect channels and server backups and say what must change.
- Control who can do what, to which channels, and keep a record of it that the product's own users cannot change.
- Watch channels, alert people when something is wrong, and expose health and metrics to other tools.
- Run on one server with one PostgreSQL database, and later on more than one, with documented backup, upgrade and recovery.

Systems it talks to: its PostgreSQL database; the partner systems behind each connector (electronic health records, lab and radiology systems, archives, brokers, databases, file and mail servers); an identity provider (planned); metrics and log collectors; browsers and API clients.

## Out of scope

Things a reader might expect this product to do that it will not. Each line is a decision, not a gap. A requirement that falls under one of these lines is scope creep and gets rejected or the line changes first. The lines that cite only doc 14 come from its non-goals and have no decision record yet (D-260 calls patient matching, a FHIR server and a marketplace "integrations or later calls"): they hold until the developer confirms or strikes them at the first review.

- E4X, Mirth's XML message model, or any layer that runs Mirth scripts unchanged: GalvaniGraph is Mirth-like, not script-compatible (D-244, D-260).
- Mirth's script APIs, such as `ResponseFactory`, `DateUtil` and `channelMap.put`: scripts are rewritten in GalvaniGraph's own API (D-244).
- Java classes, JAR loading or a Python runtime in scripts: scripts are JavaScript or TypeScript in one sandbox (D-260).
- Mirth's `<results>` XML for database rows: rows arrive as JSON (D-182).
- Exactly-once delivery across Kafka, AMQP or any other partner system: delivery is at least once (D-261).
- A message broker of its own, or its own consumer-group, partition or schema-registry management: that is the broker's job (D-261, doc 14).
- Any backend database other than PostgreSQL: connectors may reach other databases, the product stores its own data only in PostgreSQL (D-260).
- Paid editions, license keys, paid add-ons or phone-home: everything is free (D-260).
- A command-line client: scripts call the REST API (D-280).
- A FHIR server or clinical data repository, CDS Hooks, analytics views or clinical NLP: the product moves FHIR data, it is not the system of record (doc 14).
- Patient matching (EMPI), hosted terminology services, or membership in a national exchange network: integrate with one (doc 14).
- An API gateway, a developer portal for API consumers, or spec-based API mocking: put a real one in front (doc 14).
- A marketplace of SaaS application connectors (doc 14).
- Stateful stream processing, log compaction, tiered storage or geo-replication (doc 14).
- Long-running workflow orchestration, sagas or human task steps (doc 14).
- Blue-green or canary traffic shifting between channel versions: solve it in the layer that runs the servers (doc 14).
- Deny rules, per-user permission grants, or a library scope picker on roles: assignments are a union of roles, and a library's scope follows the channels chosen for it (doc 20).
- Separate engine processes per department for isolation: run separate engines (doc 20).
- A desktop administrator application: the admin console is a web application (doc 09).
- A Java Virtual Machine thread viewer or other Java operations tooling (D-260, doc 18).

## User classes

| Class | Who they are | What they need most |
|---|---|---|
| Interface developer | Builds and changes channels, scripts and code templates; often one of two or three people who own hundreds of interfaces | Build and test a channel quickly, and know it will do in production what it did in test |
| Interface operator | Deploys, starts and stops channels and answers the 2 a.m. page when a feed stops | See at once which interface is broken and why, and resend without making it worse |
| Support analyst | Reads messages to answer "did the result arrive?", in one department or all of them | Find one message among millions, without being able to change anything |
| Administrator | Runs the server, creates accounts and roles, sets policy, backs up and upgrades | Safe defaults, clear failure, and an upgrade that does not lose data |
| Privacy or security officer | Answers for PHI access, audits and incidents; may not be technical | A record of who saw and changed what that nobody can edit, and proof that cut-off means cut off |
| Migration engineer | Moves a site from Mirth Connect channel by channel | Know before cutover what will not work, with nothing silently changed |
| Connector or automation author | Writes a connector, or scripts the API from CI and other systems | A stable, documented contract with named errors |
| Partner system | The machine on the other end: an EHR, analyzer, archive, broker or web service | A correct acknowledgement that means the message is safe, and no surprise duplicates |

## Conventions

These rules govern every file in this folder. Skills and agents that read or write the SRS follow them.

**Files.** `README.md` (this file), one `<area>.md` per area with nested headings for sub-areas, `interfaces/<name>.md` for contracts other code builds against (each with its own semver in its header), and `trace.md`, which only the verifier writes.

**Requirement rows.** Every requirement is one row of a table with exactly these columns:

| ID | Requirement | Pri | Verify | Status |
|---|---|---|---|---|

- **ID** `AREA-SUB-NN`: capitals, then a sub-area, then two or more digits. Never reused. A changed requirement gets a new ID; the old row's Status becomes `Superseded by <new ID>`.
- **Pri** `P1` required for the end state, `P2` expected, `P3` nice to have.
- **Verify** how proof is obtained (ISO/IEC/IEEE 29148): `Test` (an automated test asserts it), `Demonstration` (steps run and observed), `Inspection` (a file and line show it), `Analysis` (reasoning written out).
- **Status** `Proposed`, `Accepted`, `Deferred`, `Rejected`, or `Superseded by <ID>`. Anyone may add a Proposed row. Only the developer moves a row to Accepted, Deferred or Rejected, in their own words, and each such decision gets a dated line in the change log naming every ID it moved, with the word Accepted before the IDs it accepts.

**Wording.** `shall` is mandatory, `should` is expected, `may` is permitted. Each requirement is necessary, singular (one behaviour per row), unambiguous, verifiable, and says what the product does, not how it is built. Interface specs are the exception: there the exact shape is the requirement.

**Source notes.** A Proposed row discovered during a build or drafted from existing material carries its source in a note under the table: `AUTH-USR-07: source: discovered while building the login screen, PR 214`.

**Tests.** A test that proves a requirement carries its ID in its name, for example `AUTH-USR-03: locks the account after 5 failed logins`. Where a language forbids hyphens in names, use underscores (`test_auth_usr_03_locks_account`).

**Verdicts.** (Until the first rows are accepted, `trace.md` holds only a section of provisional verdicts, marked as such.) `trace.md` records, per Accepted requirement, one of `Met`, `Partial`, `Not met`, `Regressed`, or `Cannot verify` (with the reason), and the evidence. Whoever built the work never marks it Met.

**Beside this folder.** [capabilities.md](../user/capabilities.md) stays the page that tells users what works today; this folder says what must be true at the end. [DECISIONS.md](../progress/DECISIONS.md) stays the record of why. A `D-NNN` here is a decision there, and `doc NN` is a file in [docs/design](../design/).

**Domain guardian.** When this SRS is debated, the domain seat guards HIPAA, message data integrity (never lost, duplicated or corrupted without someone being told) and Mirth Connect migration parity.

**Security defects.** This repository is public. A row states the required behaviour and never describes how a present defect could be used. A defect an outsider or a lower role can use goes to a private advisory as [SECURITY.md](../../SECURITY.md) says, not into a row, a source note or `trace.md`.

## Areas

| Area | File | What it covers |
|---|---|---|
| Authentication (`AUTH`) | [auth.md](auth.md) | Accounts, passwords, sign-in, lockout, sessions, second factors, single sign-on, API keys, cutting someone off |
| Access control (`ACC`) | [access.md](access.md) | Permissions, roles, assignments, channel-group scope, enforcement, who could reach a channel |
| Audit (`AUD`) | [audit.md](audit.md) | What is recorded, protection and retention of the record, reading it, export reasons |
| Security (`SEC`) | [security.md](security.md) | Secrets, certificates, TLS, network exposure, privileges, supply chain |
| Connectors (`CONN`) | [connectors.md](connectors.md) | What every connector guarantees, and each protocol |
| Data types (`DATA`) | [data-types.md](data-types.md) | Parsing, editing, writing, splitting, validating and acknowledging each format |
| Pipeline (`PIPE`) | [pipeline.md](pipeline.md) | Message flow, statuses, queues, retries, order, responses, crash recovery |
| Scripting (`SCR`) | [scripting.md](scripting.md) | Languages, script API, sandbox limits, code templates, the script editor's checks |
| Messages (`MSG`) | [messages.md](messages.md) | Storage, encryption, browsing, search, reprocess, export, attachments, pruning |
| Channels (`CHAN`) | [channels.md](channels.md) | Editing, deploying, dependencies, revisions, import and export, groups, testing |
| Mirth migration (`MIG`) | [mirth-migration.md](mirth-migration.md) | What a Mirth export becomes, and what the preview must say |
| Shared data (`SHR`) | [shared-data.md](shared-data.md) | Global and configuration maps, collections, data sources, resources |
| Monitoring and alerts (`MON`) | [monitoring.md](monitoring.md) | Dashboard, alerts, health, metrics, events, logs, tracing |
| Operations (`OPS`) | [operations.md](operations.md) | Install, configuration, backup, upgrade, shutdown, availability, performance |
| REST API and live updates (`API`) | [api.md](api.md) | API format, description, limits, concurrency, live feeds |
| Admin console (`UI`) | [admin-console.md](admin-console.md) | What every screen must do: access, errors, accessibility, phones, notices |

Interfaces:

| Interface | File | Version |
|---|---|---|
| Connector plugin contract (`CPI`) | [interfaces/connector.md](interfaces/connector.md) | 0.1.0 |

Review packet: `REVIEW.md` holds the recommendations and open decisions for the first review. It is deleted, with this line, once those decisions are applied.

## Completeness summary

Written by the coverage script. Do not edit between the markers.

<!-- srs-summary:start -->
Generated by srs-coverage on 2026-12-23. Do not edit by hand.

| Area | Accepted | Met | Partial | Not met or regressed | Cannot verify | Not yet verified | Test-verified with a test | Proposed |
|---|---|---|---|---|---|---|---|---|
| access.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 37 |
| admin-console.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 31 |
| api.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 26 |
| audit.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 39 |
| auth.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 92 |
| channels.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 45 |
| connectors.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 139 |
| data-types.md | 6 | 0 | 0 | 0 | 0 | 6 | 1/6 | 34 |
| interfaces/connector.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 86 |
| messages.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 40 |
| mirth-migration.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 45 |
| monitoring.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 42 |
| operations.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 40 |
| pipeline.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 48 |
| scripting.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 49 |
| security.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 33 |
| shared-data.md | 0 | 0 | 0 | 0 | 0 | 0 | 0/0 | 29 |
| **Total** | 6 | 0 | 0 | 0 | 0 | 6 | 1/6 | 855 |
<!-- srs-summary:end -->

## Change log

Newest first. One line per decision: the date, what moved, and the developer's words.

- 2026-12-23: MON-DLV-10 added as Proposed (D-529): a web request alert can say that it is over. Not a decision of the developer's: #336 asks for it.
- 2026-12-23: MON-DLV-03, SEC-NET-01, SEC-CRD-01 and SEC-CRD-03 reworded in place, all still Proposed (D-528): an alert's web request can be signed, reaches no loopback or reserved address, and has its address and secrets encrypted and left out of a backup. Not a decision of the developer's: it is what #336 asks for, and the addresses it may reach are the session's choice.
- 2026-12-23: SHR-MAP-06 added, Proposed (D-573): scripts that change the same shared map take turns, so that a count loses none. Not a decision of the developer's: it is part of #348.
- 2026-12-23: MIG-SET-12 added, and MIG-SAFE-05 reworded in place, both Proposed (D-523): a Mirth Iterator does the same after import or holds its channel. Not a decision of the developer's: it is what #800 asks for.
- 2026-12-23: MIG-SET-11 added, and SCR-KND-07 reworded in place, both Proposed (D-522): a Message Builder step sets a field of the message that goes out, and a Mirth one sets the same field after import or holds its channel. Not a decision of the developer's: it is what #800 asks for.
- 2026-12-23: MIG-SET-10 added, and DATA-GEN-06 reworded in place, both Proposed (D-521): a transformer with an outbound template makes its message from it, and a Mirth template does so after import or holds its channel. Not a decision of the developer's: it is what #801 asks for.
- 2026-12-23: MIG-SCR-03 added and MIG-SCR-01 reworded in place, both Proposed (D-519): the developer decided on 2026-12-22 that the import may turn Mirth scripts into draft scripts, with the channel off until a person accepts them.
- 2026-12-23: MIG-SET-09 added, and SCR-KND-06 and MIG-SAFE-05 reworded in place, all Proposed (D-520): Mapper steps run, and a Mirth Mapper step gives the same value after import or holds its channel. Not a decision of the developer's: it is what #800 asks for.
- 2026-12-23: OPS-TIM-03 and MIG-SCR-04 added, both Proposed (D-531): the time zone of a script's local times is set with `TZ`, and an import names it. Not decisions of the developer's: the manager session asked for one documented setting.
- 2026-12-23: SCR-API-14 added, Proposed (#343, D-530): a script helper fails loudly on what it cannot read and on an option it does not have, and its error repeats none of the data. SCR-API-05 to 07 keep their words. Not a decision of the developer's: the session that built the helpers chose it.
- 2026-12-23: MON-DLV-06 and MON-DLV-07 reworded in place, both still Proposed (D-527): when a failed alert is not tried again, and a mark on the alert whose last delivery failed. Not a decision of the developer's: it is what #336 asks for.
- 2026-12-23: MSG-STO-01, MSG-STO-03 and MSG-REP-01 reworded in place, all still Proposed (D-567): the source map is kept wherever the original is, and a reprocess runs with it. Not a decision of the developer's: it is the fix that #756 asks for.
- 2026-12-23: MSG-RET-10, CONN-DCM-03 and MIG-CON-05 reworded in place, all still Proposed (D-558, D-559): a stored DICOM image goes when its messages are deleted, unless the channel keeps its images for good, and an imported Listener keeps an image as long as its message. Not a decision of the developer's: the manager session leaned to it for #761.
- 2026-12-23: CONN-DB-10 and CONN-DB-11 added, both Proposed (D-563): a poll takes from the database only the rows it sends, and never leaves out a row that the query may have marked. Not a decision of the developer's: the manager session chose it for #780.
- 2026-12-23: CONN-DCM-16 added and MIG-CON-05 reworded in place, both Proposed (D-553, D-554): a message whose image is gone is not sent again, and an imported DICOM Listener that only sends images on keeps none. Not decisions of the developer's: they are the fixes that #750, #752 and #753 ask for.
- 2026-12-23: CONN-DCM-03, CPI-SRC-05 and CPI-SRC-06 reworded in place, all still Proposed (D-551, D-552): a stored image stays until no message of any channel can need it, and the source finds that out by the correlation id. CPI-RES-01 loses the exception for the method that is gone. Not a decision of the developer's: it is the fix that #753 asks for.
- 2026-12-23: CONN-DB-09 added, and CONN-DB-03 and CONN-DB-04 reworded to the sources that mark each row by itself, all Proposed (D-518): a database source can mark all rows of a poll with one statement, after it sent them all. Not a decision of the developer's: the manager session chose it for #775.
- 2026-12-23: CONN-DB-08 and CPI-SRC-22 added, both Proposed (D-516): a database source marks a row with its columns in any case and with what the scripts of its message set, and says so when it cannot. The note of MIG-CON-06 has what the import says of such a statement (D-517). Not a decision of the developer's: it is the fix that #725 asks for.
- 2026-12-23: CPI-DST-22 added and CONN-DST-18 reworded, both Proposed (#763, D-557): the message shows the latest answer of a destination, a refusal too, and a connector says when an ERROR without content is one. Not a decision of the developer's: the manager session chose it.
- 2026-12-23: CONN-DST-18 added, Proposed (D-556): a new answer of a destination takes what was kept of the earlier one with it. Not a decision of the developer's: it came with the tab that #759 asks for.
- 2026-12-23: PIPE-RSP-01 keeps its words, still Proposed (#718, D-501): the developer decided on 2026-12-22 that a channel set to answer on receipt stores the message, answers, and then processes its messages in the background, one at a time and in order, as Mirth's source queue does.
- 2026-12-23: SCR-API-13 added, Proposed (D-555): a script can tell that the answer to its HTTP call could not be read as it was sent. Not a decision of the developer's: it is the fix that #758 asks for.
- 2026-12-23: CONN-DST-17 and CPI-DST-21 added, both Proposed (D-514): an answer that could not be read as it was sent is marked. Not a decision of the developer's: it applies D-483, which is one, to answers, as #722 asks for.
- 2026-12-23: CONN-DCM-15 reworded in place, still Proposed (D-547): a stored image has a name that no other image gets, and keeps it when it is moved. Not a decision of the developer's: it is the fix that #748 asks for.
- 2026-12-23: CONN-DCM-15 added, Proposed (D-546): a DICOM source that moves an image never replaces an earlier copy of it. Not a decision of the developer's: it is the fix that #741 asks for.
- 2026-12-23: CPI-POL-04 added, Proposed (D-500): a polling source takes nothing while it cannot tell what it dispatched already. Not a decision of the developer's: it is the fix that #739 asks for.
- 2026-12-23: CONN-FILE-11 added, Proposed (D-504): a file that another program has open is tried again before its delete or move counts as failed. Not a decision of the developer's: it is the fix that #709 asks for.
- 2026-12-23: SCR-API-11, SCR-API-12 and SHR-COL-12 added, all Proposed (D-542, D-543): a value without a JSON form is refused in a call of the server and named in the log when a message holds it, and a search condition without a value is refused. Not a decision of the developer's: it is the fix that #727 asks for.
- 2026-12-23: PIPE-RTE-09 added, Proposed (D-544): the script of a JavaScript destination gets the maps of its message, and what it changes in them reaches what comes after it. Not a decision of the developer's: it is the fix that #728 asks for.
- 2026-12-23: PIPE-RTE-10 added, Proposed (D-549): a script that would keep only destinations the channel does not have fails, and is told of any other that it does not have. Not a decision of the developer's: it is the fix that #746 asks for.
- 2026-12-23: the note of CONN-DB-03 says that a statement that is no query is refused at deploy (D-565). No row changed.
- 2026-12-22: SHR-COL-08 reworded in place, still Proposed (#417, D-499): the developer decided on a daily cleanup of expired collection records, whatever the pruner's switch says. A record goes at the first cleanup after its life has ended, so the row names how often that runs.
- 2026-12-22: CPI-LIF-10 keeps its words, and CONN-SRC-10 is reworded in place to the same growing wait, both still Proposed (#417, D-498): the developer decided that a source that polls or subscribes starts while its partner is away, keeps trying with a growing wait, and alerts at once.
- 2026-12-22: CHAN-EDIT-08, CHAN-EDIT-09 and CHAN-EDIT-10 added, Proposed (D-512): the editor chooses the destination a channel answers from, keeps it through a rename, and says when that one cannot answer. Not a decision of the developer's: it is the fix that #711 asks for.
- 2026-12-22: MON-ALT-02 keeps its words, still Proposed (#417, D-497): the developer decided that the stages an alert offers are implemented, and that a failure matches its stage and its connector. Choosing one connector of a channel is not built (N15).
- 2026-12-22: PIPE-REC-04 keeps its words, still Proposed (#401, D-495): the developer decided on 3 interruptions, then an error and an alert, with only a person running the message again. PIPE-REC-05 keeps its words too (#401, D-496): a script that runs again may route again.
- 2026-12-22: CHAN-DEP-05 keeps its words, still Proposed. Its note has the developer's decision of that day on #503: a redeploy that fails after the stop leaves the channel off, with the error (D-487).
- 2026-12-22: CONN-DST-05 and CONN-DB-03 keep their words, still Proposed. Their notes have the developer's decisions of that day: a database query that names a variable the message lacks is an error, always (#411, D-485), and the warning at deploy is enough for a query whose lock may hold nothing (#445, D-486).
- 2026-12-22: CONN-SRC-05 and CPI-SRC-19 reworded in place, still Proposed (D-483): a source other than HTTP stores a message with bytes it cannot read, marked. The developer's decision of that day on #415. The notes of DATA-CHR-01, DATA-CHR-02 and DATA-HL7-04 follow D-483 and D-484.
- 2026-12-22: PIPE-REC-05 reworded in place, still Proposed (#716, D-506): a sending destination that has no queue or no retries left shows an error that names the message when the receiving channel has not finished it after 5 minutes. Not a decision of the developer's: it is the choice the issue recommends.
- 2026-12-22: PIPE-RSP-04 reworded in place, still Proposed (#416, D-494): a response transformer runs for a delivery by crash recovery too, and gets the variables stored when the message was routed. The developer's decision of that day.
- 2026-12-22: PIPE-RSP-01 keeps its words, still Proposed (#416, D-493): the developer decided that a channel set to answer never sends no response.
- 2026-12-22: CONN-DST-16 added, Proposed (D-482): a value filled into a URL stays in its part. The note of CONN-DST-05 has the developer's decision of that day on #414: a URL or an email address whose variable the message lacks refuses the send. Its wording stands.
- 2026-12-22: CONN-DST-02 and CONN-DST-12 reworded in place, still Proposed (#416, D-492): the time limit set on a destination decides, above 5 minutes too. The developer's decision of that day.
- 2026-12-22: DATA-GEN-07 added, Proposed (D-478): no write to a field number that no message has. Not a decision of the developer's: found by a review and filed as #705.
- 2026-12-22: CONN-CHN-01, SCR-API-04 and PIPE-REC-05 reworded in place, still Proposed (#582, D-480): what a channel that hands a message on is told follows the target's response mode, and a script gets an error of the target as a result. The developer decided it: how a channel responds depends on how it is set up, and `routeMessage` throws when it gets no response.
- 2026-12-22: CONN-DCM-14 added, and CONN-DCM-13 reworded in place, both Proposed (D-475): a UID with other characters than digits and dots is refused too. The developer's decision of that day on #565.
- 2026-12-22: PIPE-QUE-04 keeps its words, still Proposed (#568, D-469): the developer decided to hold the order.
- 2026-12-22: CONN-DST-15 added, and CONN-DST-13 and PIPE-QUE-09 reworded in place, all Proposed (D-474): no part of an answer is stored that is too large or damaged, and the message is an error that is not sent again after an answer of success. The developer's decision of that day on #561 and #577.
- 2026-12-22: PIPE-RTE-07 and CONN-CHN-02 reworded in place, still Proposed (#588, D-468): one count of hops for destinations and scripts, with a limit of 25 instead of 10. The developer decided the count and the number.
- 2026-12-22: CHAN-ORG-03 added, Proposed (D-472): everyone who may read channels sees the tags. The developer's decision of that day on #637.
- 2026-12-22: CONN-DST-14 added, Proposed (D-473): an answer cut short by a dropped connection stays an error. The developer's decision of that day on #562.
- 2026-12-22: CONN-DCM-10 keeps its 2 GB, still Proposed (D-407, D-C3): the developer confirmed the default that day.
- 2026-12-22: AUD-CHG-07 reworded in place, still Proposed (#700): the record names each deleted message, not only how many. Not a decision of the developer's: a single deletion and an export name theirs already.
- 2026-12-22: API-RSP-06 added, Proposed (D-463): the id of a message is a number everywhere. Not a decision of the developer's: it is the fix that #686 asks for.
- 2026-12-22: AUD-CHG-07 added, Proposed (D-466): a message is not deleted or resent without its record. Not a decision of the developer's: it is the fix that #691 asks for.
- 2026-12-22: OPS-BAK-01 reworded in place, still Proposed (D-465): a backup that could not be checked is kept under a name that says so. Not a decision of the developer's: it is the fix that #694 asks for.
- 2026-12-22: UI-ACT-10 reworded in place, still Proposed (D-461): it covers a resend too. Not a decision of the developer's: it is the fix that #687 asks for.
- 2026-12-22: API-CHG-06 added, and API-CHG-04 and UI-ACT-10 reworded in place, all Proposed (D-459, D-460): a sent or reprocessed message that may be stored is not answered or shown as refused. Not a decision of the developer's: it is the fix that #683 and #685 ask for.
- 2026-12-22: UI-ACT-10 added, Proposed (D-458): a restore or a sent message whose answer is lost is not shown as not done. Not a decision of the developer's: it is the fix that #682 asks for.
- 2026-12-22: MSG-RET-13 and MSG-RET-14 added, both Proposed (D-456, D-457): a setting of the pruning schedule is carried out however it is saved, and a restore says which one it could not carry out. Not a decision of the developer's: it is the fix that #674 and #676 ask for.
- 2026-12-22: AUTH-SES-15 added, Proposed (D-455): a request of the console belongs to the sign-in it was started under. Not a decision of the developer's.
- 2026-12-22: MSG-RET-11 and MSG-RET-12 added, both Proposed (D-449): no pruning starts on a schedule that is off, and a change of the schedule that cannot be carried out is refused. Not a decision of the developer's: it is the fix that #671 asks for.
- 2026-12-22: UI-ACT-09 added, Proposed (D-445): edited text keeps its line ends. Not a decision of the developer's: it is the fix that #646 asks for.
- 2026-12-22: UI-ACT-08 added, Proposed (D-439): a message that could not be sent from the dashboard is given back to its writer. Not a decision of the developer's: it is the fix that #650 asks for.
- 2026-12-22: SHR-COL-11 added, and SHR-COL-04 and SHR-COL-10 reworded in place, all Proposed (D-442): a save made on an older version of a collection or a record is refused, and the answer to a record's change holds its version too. Not a decision of the developer's: it is the fix that #632 asks for, and that a record's version may be left out keeps D-410.
- 2026-12-22: SEC-CRT-03 added, Proposed (D-443): a stored private key goes only when someone replaces it or removes it. Not a decision of the developer's: it is the fix that #645 asks for.
- 2026-12-22: UI-ACT-07 added, Proposed (D-441): an editor keeps unsaved changes and saves them only over the version they were made on. Not a decision of the developer's: it is the fix that #619 asks for.
- 2026-12-22: API-RSP-05 added, Proposed (D-437): a paged list has an order in which no two entries are equal. Not a decision of the developer's: it is the fix that #613 asks for.
- 2026-12-22: CONN-DCM-13 added, and PIPE-QUE-09 names it, both Proposed (D-423): an image whose UID is too long is refused, not sent under part of it. Not a decision of the developer's: it is the first option of #482, and the Listener's rule.
- 2026-12-22: CONN-DST-13 added, and SCR-ISO-06 reworded in place, both Proposed (D-422): a compressed answer is stored decompressed, no answer changes whether a message counts as sent, and the 10 MB of a script's call count decompressed too. Not a decision of the developer's: it applies D-358.
- 2026-12-22: MIG-CON-01 and MIG-CON-03 reworded in place, still Proposed (D-421): an imported TCP or HTTP Sender keeps how long it waits, a TCP Listener its connection limit, and an HTTP Sender names its character set. Not a decision of the developer's: it applies D-301.
- 2026-12-22: CONN-DB-07 added, Proposed (D-418): a MySQL password goes over a plain connection only under a key someone set. Not a decision of the developer's: it follows the rule that credentials are not given away without the operator asking.
- 2026-12-22: SCR-API-09, SCR-API-10 and PIPE-RTE-08 added, all Proposed (D-509, D-510, D-511): a value a script takes out of a map stays out, one that JSON has no form for keeps its name, and destinations that run side by side do not see each other's changes. Not a decision of the developer's: it is the fix that #724 asks for.
- 2026-12-21: CONN-FHIR-06 added, Proposed (D-416): the reason the FHIR destination records quotes no text from the message. Not a decision of the developer's: it applies the rule of DATA-GEN-04.
- 2026-12-21: AUD-SIGN-06 added, Proposed (D-415): a refused change of one's own password is recorded with its reason. Not a decision of the developer's: it follows AUTH-LOG-03 and AUD-SIGN-01.
- 2026-12-21: AUTH-SES-14 added, Proposed (D-414): a console sign-out covers the browser's other tabs, and nothing one user read is shown to the next. Not a decision of the developer's: it follows AUTH-SES-04 on a shared workstation.
- 2026-12-21: CONN-EML-03 added, Proposed (D-412): an email that cannot be read costs only itself, and is reported. Not a decision of the developer's: it follows the rule that no message is lost silently.
- 2026-12-21: SHR-COL-10 added, Proposed (D-410): a change to a collection record answers with its identifier only. Not a decision of the developer's: it follows the permission that reading a record takes.
- 2026-12-21: SEC-CRD-04 reworded in place, still Proposed (D-409): refusing to save anything also meets it, as an update of a data source does. Not a decision of the developer's: it applies D-332 and D-335.
- 2026-12-21: MIG-CON-02 reworded in place, still Proposed (D-408): a listener's Basic sign-in is imported when the system can check it. Not a decision of the developer's: it applies D-301.
- 2026-11-26: PIPE-REC-05 reworded in place, still Proposed (#401, D-403): the sending channel shows the outcome of the message the receiving channel holds, and sends again when that cannot be told. Not a decision of the developer's: it follows the rule of the task that a duplicate check never drops a message.
- 2026-11-25: AUTH-KEY-11 reworded in place, still Proposed (#450): enabling a key whose issuer does not hold what it holds is refused with the reason, rather than shown active. The developer's words: "My pick between refusing and changing the list is refuse, because it fails safe and keeps the list honest."
- 2026-11-25: CONN-SMTP-01 reworded in place, still Proposed (#414, D-398): the error says how many recipients were refused, and the stored response names them. Not a decision of the developer's: it applies the default of D-C2.
- 2026-11-25: CONN-TCP-03 reworded in place, still Proposed (#414, D-399): only a segment named MSA counts, MSA-1 is read as its first value in either case, and any MSA-2 is accepted when the message sent has no MSH-10. Not a decision of the developer's: the task asked to refuse only what cannot be an accept.
- 2026-11-25: CONN-CHN-01 reworded in place, still Proposed (#414, D-393): a Channel destination records an error that the target's response mode hides from its own sender. Not a decision of the developer's: it follows D-211 and D-231.
- 2026-11-25: Accepted DATA-HL7-05, DATA-HL7-09, DATA-HL7-10, DATA-HL7-11, DATA-HL7-12, DATA-HL7-13 (#194, D-392). Before acceptance, DATA-HL7-05 was narrowed in place to the rows it cites, DATA-HL7-09 was reworded in place (UTF-16 code units, the surrogate-pair rule, DATA-HL7-11's UTF-8), and DATA-HL7-11 to DATA-HL7-13 were added for the decision's defaults. The developer's words: "Mark them Accepted (I've decided)".
- 2026-11-25: DATA-HL7-05 reworded in place, DATA-HL7-09 and DATA-HL7-10 added, all still Proposed (#194): MSH-18 names the character set of hex escapes, and a channel setting says when the sender writes code points. The developer's words: "Build the switch (my pick)."
- 2026-11-25: AUTH-KEY-10 reworded in place, still Proposed (#419): the access must come back at least until the key's end, or the key is disabled. The developer's words: "Apply the picks".
- 2026-11-24: Created by an unattended pilot of the srs skills. Every row is Proposed; nothing has been decided.
