# AGENTS.md

Instructions for AI coding agents (Claude Code, Codex and others) working in this repository. `CLAUDE.md` imports this file, so edit this one.

## Project Overview

**GalvaniGraph** — A modern, open-source healthcare integration engine built from scratch in Node.js/TypeScript. Spiritual successor to NextGen Connect (Mirth Connect), redesigned natively for the Node.js ecosystem.

> The project is named GalvaniGraph (formerly GalvaniFlow, and before that Mirthless; D-309, D-205). The name is centralized in the package.json `name` field. Markers that guard against reprocessing keep the old names readable: see D-309 before renaming anything a running install has already written.

GalvaniGraph is a message routing and transformation engine for healthcare systems. Core concepts:

- **Channels** — message processing pipelines with a source connector (inbound) and destination connectors (outbound)
- **Connectors** — protocol adapters: TCP/MLLP (HL7), HTTP/REST, File, SFTP, Database, DICOM, FHIR, SMTP, Email, JavaScript, Kafka, AMQP (RabbitMQ)
- **Transformers** — JavaScript/TypeScript steps that convert messages between formats (HL7v2, XML, JSON, FHIR, DICOM, delimited)
- **Filters** — JavaScript conditions controlling message flow through the pipeline
- **Code Templates** — reusable JavaScript functions shared across channels
- **Alerts** — configurable notifications triggered by channel events/errors

---

## CRITICAL PRINCIPLES

### This Is Healthcare Software

Every line of code you write may be part of a system that routes patient lab results, medication orders, or emergency alerts. Bugs don't just cause 500 errors — they can delay treatment. Keep this in mind always.

- **Data integrity is non-negotiable.** Messages must never be silently lost, duplicated, or corrupted.
- **HIPAA compliance matters.** PHI (Protected Health Information) access must be auditable. Message content is PHI.
- **Fail safe, not silent.** If something goes wrong, surface it loudly (error status, alerts, logs). Never swallow errors.
- **Defensive at boundaries.** Validate all external input (API requests, connector data, user scripts) with Zod. Trust nothing from outside.

### YAGNI (You Aren't Gonna Need It)

Do NOT build features, abstractions, or flexibility that aren't explicitly required by the current task.

- No "just in case" parameters, config options, or extension points
- No premature abstractions: don't build a helper for one caller. Before writing a helper, search `lib/` and `packages/core-util` for one that already does the job. A second copy of an existing helper is a defect. The helpers below each had copies before. Lint (`eslint.config.js`, `SHARED_HELPERS`) fails a non-exported function, or a const holding a function, named like one of them. `formatTimestamp` is the exception, because core-util's HL7 formatter uses the name for another format.
  - `mapErrorToStatus` and `errorResponse` in `server/src/lib/controller-helpers.ts`: ServiceError code to HTTP status (500 otherwise), and the `{ code, message }` body (`INTERNAL` otherwise). `actorOf` there is who a change is by. The request's log line carries the cause of a 500 body `errorResponse` made, so add details to that body in place, never to a copy (D-402). A controller with a different status for one code wraps `mapErrorToStatus`, as `user.controller.ts` does.
  - `foundOrThrow` in `server/src/lib/service-error.ts`: a read that may find nothing, as the value or null. Only NOT_FOUND is null; any other failure is thrown, never taken as missing. `valueOrThrow` there is the value of a Result, inside a `tryCatch`.
  - `pgCode` and `uniqueConstraint` in `server/src/lib/pg-error.ts`: the Postgres error code of a failed statement, and the unique constraint it hit. `PG_ERROR` there names the codes.
  - `storedText` in `server/src/lib/content-crypto.ts`: the text of a stored row of message content or of an attachment, decrypted when its `is_encrypted` says so and never by how the text begins (D-696). So a query for content selects the flag too, and a condition on content leaves the flagged rows out.
  - `escapeCsvField` in `core-util` (CSV field escaping with the formula-injection guard; `server/src/lib/csv.ts` re-exports it), and `saveFile` and `saveBlob` in `web/src/lib/download.ts` (a file made in the page, or a Blob the server sent, downloaded).
  - `isBlockedHostname`/`isBlockedAddress` (script `httpFetch`) and `isReservedHostname`/`isReservedAddress` (Test Connection, alert webhooks) in `engine/src/sandbox/ssrf.ts`: both SSRF policies, built from one set of ranges. `guardedLookup` in `server/src/lib/guarded-lookup.ts`: the DNS lookup of a socket that may connect only to an address its policy allows. `checkBeforeProxy` in `proxy-check.ts` beside it comes before each HTTP request that is given such a lookup, which Node does not use when a proxy connects (D-701). `assertHostAllowed`, `assertDatabaseAllowed` and `testLookup` in `test-address.ts` there are the policy of a connection test. `connectTo` and `addressesOf` in `connectors/src/checked-socket.ts` (exported from `@galvanigraph/connectors`) are for a client library that looks names up by itself: a socket connected to an address that a lookup gave. `withReason` in `nested-errors.ts` beside it is the error of a failed connect with the reason of each address, which Node's own has no text for. `withoutBrackets` in `ssrf.ts` takes the brackets off an IPv6 address of a URL. `check-node.ts` in `server/src/lib` is the first import of a program that must not begin on a Node version the server does not run on (`node-version.ts`, D-701).
  - `hashToken` and `matchesTokenHash` in `server/src/lib/token-hash.ts`: how a refresh token or API key secret is stored (SHA-256) and checked (constant time). `hashPassword` and `verifyPassword` in `server/src/lib/password.ts`: a password's bcrypt hash and its check, off the event loop and at most 2 at once (D-324); `NO_PASSWORD` there is what is stored for an account that has none (D-634). `revokeSessions` in `server/src/lib/revoke-sessions.ts` is the one way to end all sessions of a user, or all but one, and with them each sign-in of theirs that is under way: one that takes more than a request begins with `markSignIn` there and asks `endedSince` under the user's row before it opens a session (D-704).
  - `isHostValue`, `thrownText` and `ownString` in `engine/src/sandbox/sandbox-value.ts` (the first two exported from `@galvanigraph/engine`): whether a thrown value can be read without running a script's getters or Proxy traps, its text when a script may have made it, and its own `message` or `code` (D-329). `scriptReturnText` there (exported too): what a script returned, as text, which for a parsed message is its own text and not JSON, or undefined for nothing. `MessageText` in `script-input.ts` beside it is the only way to give a script a message of a data type; the sandbox reads it.
  - `isScriptEnded` in `engine/src/sandbox/script-process-handle.ts` (exported too): whether a script failed because its process was ended. What it had done by then is not known, so nothing runs it again by itself (D-574).
  - `inTestTurn` in `server/src/lib/test-turn.ts`: a test of a script or a channel waits its turn in it, one at a time per server, and `untilCallerLeaves` in `controller-helpers.ts` is the signal that ends one nobody waits for. `runCaseInProcess` in `server/src/channel-test/case-process.ts` runs a test of a channel, and `channelDetail` in `server/test/channel-detail.ts` makes a channel for a test without a database (D-603).
  - `testDifferences`, `testVerdict` and `missingCount` in `core-util/src/channel-test-differences.ts`: what came out of a test of a channel beside what its case expects, and whether it passed (D-604). `resultDifferences` there compares two whole results, for a replay of stored messages, which `storedCase` in `server/src/channel-test/stored-case.ts` makes cases of (D-607). `runUnlessBusy` in `server/src/services/channel-test-run.ts` runs one of many. `auditContext` in `server/src/lib/controller-helpers.ts`: who asks, for the audit log.
  - `identifyingFields` in `web/src/lib/identifying-fields.ts`: the fields of an HL7 message that can name a person, with their values, to be looked at before a text is kept. `web/src/lib/test-case-form.ts` is a test case while it is edited, and `ResultSection` in `web/src/components/editors/ResultSection.tsx` a part of a test's result (D-605).
  - `readScriptLog` and `withScriptLogRun` in `core-models/src/scripting/script-log.ts`: what a connector's scripts logged, as it is stored with the message, and that text after another run (D-387). `ScriptRunLog` in `engine/src/sandbox/script-run-log.ts` keeps one run's lines and passes them on; `serverScriptLog` in `server/src/lib/script-log.ts` writes them to the server log while that is on.
  - `parseDate`, `formatDate`, `parseHl7Time`, `formatHl7Time`, `addToDate` and `ageAt` in `core-util/src/dates`: dates by a pattern, HL7 timestamps with their precision, and calendar arithmetic, each in a time zone (D-530). Their errors never repeat the text, which may be a birth date. `wallTime`, `instantOf` and `utcOf` there turn an instant into what a clock in a zone shows and back, and `serverTimeZone` and `runsInZone` say what zone Node runs in (D-531).
  - `readOptions` in `engine/src/sandbox/script-helpers.ts`: the options of a script helper, refused when one is unknown or undefined. `Hl7Segment` and `groupSegments` in `core-util/src/hl7/hl7-segment.ts`: one segment as an object, and segments in groups; the functions that read and write a segment's data are in `hl7-segment-data.ts` beside it.
  - `isPlainObject` and `errorInfo` in `core-util`. `errorInfo` builds the `{ errMsg, name, stack }` log record for any thrown value, with the `statement` of a failed database statement, which its message leaves out (D-462). So log it whole, never the message alone: lint fails that in a `logger.error` of the server. An error made from the text of another takes it as its `cause`.
  - `restoreFailure` and `logEntryFailure` in `server/src/lib/entry-failure.ts`: the line for one entry that an import or a restore could not write, in an answer that succeeds, and its log line.
  - `formatBytes` in `web/src/lib/system-health.ts`, `formatTimestamp` in `web/src/lib/format.ts` (the caller passes the label for a missing time), and the certificate `expiry*` helpers in `web/src/lib/certificate-expiry.ts`.
  - `getStr`, `getNum`, `getBool`, `getTls*` and `propertyUpdaters` in `web/src/components/channels/common/connector-properties.ts` for connector forms.
  - `compileScript` and `compileErrorMessages` in `engine/src/sandbox/script-compiler.ts`: compile a user script the way deploy does, and turn its errors into `Line N: <text>` on the script's own lines. Script validation uses both. `runsOwnScript` there: whether the engine runs the script text of a rule or step of a type.
  - `mappedValueScript` and `putInMap` in `engine/src/sandbox/field-steps.ts` (exported): the script of a value with Mirth's default and replacement rules, for a step made of fields and for the import (D-520). `fieldWrite` in `field-writes.ts` beside it (exported too): the script that puts a value in a field of a message, and fails where it cannot tell which field that is (D-522). `pathProblem` in `field-paths.ts` there: why a path of a step names no field of a message of its type, or null.
  - `wrapScriptBody` and `scriptBodyPosition` in `core-models/src/scripting/script-check.ts`: a script as the body of the function the engine runs it in, and a position in that wrapped text back on the script's own lines. The compiler, the deploy type check and the editor's type check use both (D-297). `scriptLines` there: a script's lines, by every line end that JavaScript knows.
  - `toPoolConfig` in `connectors/src/database/connection-pool.ts`: a database connector's pool config from its connection fields. `createPool` in `create-pool.ts` beside it is the pool of a vendor. `codeOnly` in `lock-clause.ts` beside it is a SQL text with its comments and quoted text masked, at the same length, `readsOnly` in `reads-only.ts` whether a text shows one query that marks no rows itself, in doubt false (D-563), `mayLeaveSomething` there whether a statement may leave a setting, a lock or a temporary table in its connection (D-662), and `resultColumns` in `result-columns.ts` (exported from `@galvanigraph/connectors`) the columns a query returns, or null when its text does not tell (D-517). `readingTransaction` of a `DatabasePool` reads a whole result, in parts where the driver can, and may write in the same transaction (D-518).
  - `QuarantineLedger` and `dispatchQuarantined` in `connectors/src/quarantine-ledger.ts`: the quarantine set, its sidecar ledger and the step that reads a file, dispatches it, checks that it is still what was read and then settles it (D-357), for any polling file source. The source supplies only the storage. The ledger file names, current and pre-rename, are `QUARANTINE_LEDGER_NAMES` and `isQuarantineLedgerName` in the same file.
  - `freePort` in `connectors/src/__fixtures__/free-port.ts`: a port for a connector test's config that needs one before it listens, below those the system gives to other processes (#730). A server the test owns can listen on port 0 instead. Lint fails the usual shapes of a fixed port in a connector test (#376). `startRelay` in `relay.ts` beside it: a way to a partner that a test can freeze, or that passes only so many bytes of its answers.
  - `tempFileName` and `isTempFileName` in `connectors/src/temp-file.ts`: the temporary name a file destination and the quarantine ledger write under, which no source reads (D-357). `startSftpServer` in `connectors/src/__fixtures__/sftp-server.ts`: an SFTP server in the test process, without the `posix-rename` extension. `startSqlServerPartner` in `sqlserver-partner.ts` beside it: what a SQL Server answers a sign-in, which may send the client on to another server. `cutOffAppend` in `connectors/src/file/file-dispatcher.ts`: the answer of an append that failed once its file was open, which no queue sends again (D-707).
  - `connectFresh` and `closeQuietly` in `connectors/src/client-lifecycle.ts`: connect a polling receiver's remote client, or close it, under a timeout. `STOP_CLOSE_MS` and `HALT_CLOSE_MS` there are how long a stop and a halt wait for a partner to answer a close.
  - `openWithinRoots`, `writeWithinRoots` and `folderWithinRoots` in `connectors/src/file/file-write.ts`: a local file opened or written, and a folder made, only inside `FILE_CONNECTOR_ROOTS` (D-564). Lint fails `fs.writeFile` and its like in a connector. `resolveWithinRoots` in `file-roots.ts` beside it is the check alone, for a read or a move.
  - `retryWhileInUse` in `connectors/src/file-in-use.ts`: a delete or move of a local file, tried again for about 1.5 seconds while Windows says that the file is in use (D-504). `retryUnlessWritten` in `connectors/src/file/file-version.ts` is the same for a name that another file can get, as in the File destination, and does not touch one that was written meanwhile; `versionOf` there is a file's size and time. `exists` in `connectors/src/__fixtures__/exists.ts`: whether a test's file is there, and not "gone" while Windows is still deleting it.
  - `retryWaitMs` in `core-util/src/retry-wait.ts`: how long to wait after so many failures in a row. `PollBackoff` in `connectors/src/retry-wait.ts`: the same for a source that polls a partner that is away (D-498).
  - `actOnImage`, `storedImages` and `imagesStay` in `connectors/src/dicom/` (exported from `@galvanigraph/connectors`): the one delete or move of a stored DICOM image, a channel's images by correlation id, and whether nothing may remove them. `inputsLeftBehind` in `server/src/services/input-state.ts` is whether any channel still needs an image, and `recordDeletedMessages` in `server/src/lib/image-removals.ts` what every delete of messages calls first, in its transaction, so that the images go too (D-559).
  - `httpPartner` in `connectors/src/http/http-dispatcher.ts` and `fhirAddress` in `fhir/fhir-dispatcher.ts` beside it (exported from `@galvanigraph/connectors`): where a message goes and the TLS it goes with, for the send and for Test Connection, which so fails where every send does (D-694). `asWritten` in `address.ts` is the message that Test Connection fills them with.
  - `redirectMessage` in `connectors/src/redirect.ts`: the ERROR text for a 3xx answer, which the HTTP and FHIR destinations never follow.
  - `createNodemailerTransport` in `connectors/src/smtp/smtp-dispatcher.ts` (exported from `@galvanigraph/connectors`): builds a nodemailer transport for the SMTP connector and the server's own mail. SMTP Test Connection (`connection-test.service.ts`) builds its options with `buildNodemailerOptions` from the same file, so it logs in as the connector does. `readRecipients` in `recipients.ts` beside it (exported too) reads an address list, and says which entries nodemailer would leave out without a word (D-595); `readSender` there is the one address of a sender, or null (D-597), and `firstAddress` the address in a field of an email that came in (D-693).
  - `unescapeControlChars` (typed `\n`, `\r`, `\t`, `\\` to the characters) and `isSecretSetting` (which settings hold secrets) in `core-util`. The web depends on core-util.
  - `fillPlaceholders`, `recordLookup` and `placeholderNames` in `core-util/src/placeholders.ts`: every `${name}` template (D-275). `substituteTemplate` in `connectors/src/message-template.ts` is one with `${msg}` and the ids of the message, and `templateVariables` there the variables it looks up. A template with built-in names looks those up first and passes the rest to it. In a setting that decides where a message goes, a destination fills with `fillAddress` or `fillUrl` in `connectors/src/address.ts`, which refuse the send for a name the message lacks (D-482).
  - `xmlDecoder`, `escapeXmlText` and `escapeXmlAttribute` in `core-util/src/xml-references.ts`: the references of an XML text to characters and back. Every `XMLParser` takes the first as its `entityDecoder`, but for the two in `engine/src/pipeline/xml-order.ts`, which keep references as they are written: the library's own reads `&#233;` only with the HTML names on, and drops what XML does not allow without a word (D-570).
  - `fillWebhookBody` and `webhookBodyProblem` in `core-util/src/webhook-body.ts`: the JSON body of an alert webhook with its `${name}` filled in and escaped, and why a body cannot be used, for the server and the editor. `webhookToStore` and `sendWebhook` in `server/src/lib/alert-webhook.ts` are the only code that handles its URL and secrets (D-528). `SecretField` in `web/src/components/common/SecretField.tsx`: a write-only field for a secret that may be stored.
  - `certificatesInUse` in `server/src/services/connector-tls-resolver.ts`: the stored certificates that a connector connects with, by the rule that its deploy uses. A connector type that begins to take certificates goes into `TAKES_CERTIFICATES` there, or the alert before one expires does not see it (D-661).
  - `plural` in `core-util` (`web/src/lib/format.ts` re-exports it): a number with its word.
  - `formatTimestampWith` in `web/src/lib/format.ts`: the missing/unparseable rule for any time on screen, with the screen's own view of a valid time (D-278).
  - `toDateTimeLocal` and `fromDateTimeLocal` in `web/src/lib/datetime-local.ts`: an ISO time as a `datetime-local` input's value and back. Pass the stored time as `saved`, so one nobody changed is sent back as stored. `sentDateTimeLocal` there is what to send: a value it cannot read goes as typed, for the server to refuse.
  - `CONTENT_TYPE` in `core-models/src/constants.ts`: the numbers stored message content is keyed by. Outside a test, never write one as a literal or a local constant.
  - `getNum` reads only finite numbers (D-276), and the connector schemas read digits as text through `wholeNumberSchema`; `readTlsServerOptions`/`readTlsClientOptions` in `connectors/src/tls.ts` refuse a non-object `tls` (D-277). `serverName` there is the name a connector gives a server in the TLS handshake (SNI): the host without a dot at its end, and none for an address or for what is no host name, which Java servers refuse (D-436).
  - `stableJson`, `byText`, `ScriptFiles` and `gitArchive` in `server/src/lib/channel-files/`: the files of an export for Git (D-622), and `readChannels` and `readLibraries` there, which read them back from an archive that anybody may have made (D-624), and `changedFiles` there, which files of two exports differ. `dryRun` in `server/src/lib/dry-run.ts` runs work in a transaction and takes it back (D-625). Equal content gives equal bytes: JSON with sorted keys and texts by line, a list sorted the same on every server, scripts and other JSON in files of their own, and the tar. `sendTar` in `server/src/lib/controller-helpers.ts` answers with one.
  - `messageConditions` in `server/src/lib/message-filter.ts`: the messages of a channel that a filter names, for the list and the export (#835). `matchedMessages` there is where their page is read from, and Traffic's: up to `findFirstLimit` matches are all found first, as Postgres would read every message to find a few (D-645).
  - `containsPattern` in `server/src/lib/like.ts` (a LIKE pattern from user text), `emitSuccessEvent` in `server/src/lib/event-emitter.ts` (an INFO/SUCCESS audit event), and `buildEventWhereConditions` in `server/src/services/event.service.ts` (the event list and export filters).
  - `errorMessage` in `web/src/lib/error-message.ts` (text for an unknown thrown value, with the caller's fallback), `definedSearchParams` in `web/src/lib/search-params.ts` (query params without the unset ones), `messageFilterParts` in `web/src/lib/message-filter-query.ts` (the message search and export filters), and `updateTls` on `propertyUpdaters` for a connector form's TLS fields.
  - `groupNamer` in `web/src/lib/channel-access.ts`: a channel group's name from its id, for any scope on screen.
  - `useChannels` in `web/src/hooks/use-channels.ts`: every channel the reader may see. `ChannelsField` in `web/src/components/common/ChannelsField.tsx`: every channel or chosen ones, for an alert or a library. It keeps a chosen channel that is not in the list (#598); a picker of its own would drop it.
  - `typedOver`, `mixesLineEnds` and `toLf` in `web/src/lib/line-ends.ts`: a text edited in a `textarea` with the line ends it was stored with (D-445). `typedMessage` there is for a text that may be HL7, which gets CR when it is pasted (D-605). `changesTo` in `web/src/lib/changes-to.ts`: only the fields of a form that differ from what is stored.
  - `signInSignal` in `web/src/lib/sign-in-signal.ts`: aborts when the sign-in a request was started under ends (D-455). `apiFetch` passes it; a `fetch` of your own must too.
  - `changeError` and `mayBeDone` in `web/src/lib/lost-answer.ts`: the error to throw for a change that was answered one, and whether a change that failed may have been made all the same, because its answer was lost.
  - `useLeaveQuestion` in `web/src/hooks/use-leave-question.ts`: whether an editor asks before unsaved changes are left, also while a save runs (#654). Lint fails another `useBlocker`.
  - `useKnownGroups` in `web/src/hooks/use-known-groups.ts`: the channel groups and who is in them, or nothing until both have loaded. Offer no change of a channel's group without them (#459). `useChannelPermissions` in `web/src/hooks/use-channel-permissions.ts`: what the reader may do with a channel, by its groups, for a page that has a channel (#639). `has` of `usePermissions` says yes for someone who holds it on another one.
  - `parseHeaderLines` in `core-models/src/schemas/http-connector.schema.ts`: header text (`Name: value` per line) to a map, for the HTTP schema and the web headers editor; `headerMapSchema` there is the headers field (text or map) the HTTP and FHIR schemas share. `requiredTextSchema` (text that is not blank, kept as given), `trimmedTextSchema` (required text without its surrounding spaces) and `pollingIntervalSchema(min, default)` (capped at `MAX_TIMER_DELAY_MS`, the longest delay Node's timers honour) in `core-models/src/schemas/connector-property-fields.ts`. `optionalTlsSchema`, `withoutKeys` and `charsetSchema` in `core-models/src/schemas/connector-property-fields.ts`: a connector schema's optional `tls` object, its dropped legacy keys, and a payload charset with the old names (`UTF-8`, `ISO-8859-1`) mapped; the editor's list of those charsets is `CHARSET_OPTIONS` in `web/src/components/channels/common/charset-options.ts`.
  - `regexError` in `core-models/src/regex-error.ts`: why a pattern does not compile, or null. The alert schema, the engine and the web use it.
  - `createThrottle` in `core-util/src/throttle.ts`: run a function at most once per interval, at once for the first call and once at the window's end for the calls after it (D-306). The server coalesces live socket events with it (`emitToRoomCoalesced` in `server/src/lib/socket.ts`) and the web throttles their refetches (`useThrottledSocketEvent` in `web/src/hooks/use-socket.ts`).
  - `useSettled` in `web/src/hooks/use-settled.ts`: a typed value once typing has paused, for a search that follows it.
  - `withoutDefaults` in `core-models/src/schemas/without-defaults.ts`: a create schema without its defaults, for the schema of an update. `.partial()` alone fills a default in for each field the request leaves out (D-360); `update-schemas.test.ts` fails on a default, transform, preprocess or catch in a core-models schema named `update…`, `upsert…`, `set…` or `patch…`, but for `setAssignmentsSchema`. It does not see a schema inside a server route.
  - `idSchema` in `core-models/src/schemas/id.schema.ts`: an id from outside the server (a path, query, body, socket message or file), in lower case as Postgres returns it (D-349). Lint fails `.uuid()` and `.guid()`. `useAddressId` and `useAddressQueryId` in `web/src/hooks/use-address-id.ts`: the same for an id in the web's address (D-368). Lint fails another `useParams`. The router keeps a page when only the id changes, so a page with state of its own renders an inner component with the id as its `key` (#607).
  - `useExistingPage` in `web/src/hooks/use-existing-page.ts`: for a table paged by the server, goes to the last page left when the rows of the page on screen are gone (#599). Every such table uses it, and has a case in `emptied-last-page.test.tsx`.
  - `decodeWindows1252`, `decodeAscii` and `singleByteDecoder` in `core-util/src/single-byte.ts`: bytes as Windows-1252, as US-ASCII, or in another single-byte charset that `TextDecoder` reads differently by Node version. Never give `TextDecoder` a charset from outside: its labels `latin1`, `iso-8859-1` and `us-ascii` mean Windows-1252 too (D-351, D-484). `strictDecoder` and `lenientDecoder` in `connectors/src/encoding.ts` do it right, throwing for a byte the charset does not have, or marking it U+FFFD. `decodePayload` there, with `warnOfCharset`, is how a source reads bytes as text and says what it could not read (D-483). `charsetFlag` in `core-util/src/charset-flag.ts` carries that `charsetError` on, for a source map, an answer or a result, and `unreadAnswer` in `encoding.ts` is its text for an answer; `answerEntry` and `replaceEarlierAnswer` in `engine/src/pipeline/answer-fault.ts` put a destination's in the `responseMap` and beside the stored response (D-514), where the second also removes what an earlier answer left (D-556); `clearEarlierAnswer` there is for a refusal without content that the connector says is the partner's, and `partnerAnswer` in `connectors/src/base.ts`, or a `RefusedError` thrown in `attemptSend` there, is how a connector says it (D-557). `declaredCharset` there is the charset of a Content-Type, `decodeAnswer` there an HTTP answer that is not compressed, `readAnswer` in `connectors/src/answer.ts` (exported from `@galvanigraph/connectors`) any HTTP answer, decompressed up to a limit (D-422). `isBinaryType` in `connectors/src/binary-type.ts` says whether a Content-Type is one that a channel keeps as base64 (D-585). `readFields` and `parseField` in `connectors/src/mime-header.ts` read the header of an email or of a part of a multipart body, and a field with its parameters, in time that follows their length (D-649). `exchange` in `connectors/src/http-exchange.ts` is the one way a destination sends over HTTP and reads the answer, never `fetch` (D-474), and `askStatus` there is the same for Test Connection, without the body (D-694). `decompress` in `connectors/src/content-coding.ts` is for a body in either direction. `requestHeaders` and `answerHeaders` in `connectors/src/http-headers.ts` give scripts the headers of one, a repeated header as a list and without its credentials (D-582, D-584); `answerHeadersWithCookies` there is for `httpFetch` alone (D-654). `encodeText` in `encoding.ts` writes text in a connector's charset, or throws when the charset cannot hold it (D-358); `decodeBase64` in `engine/src/base64.ts` (`encoding.ts` re-exports it) throws for what is not base64, where `Buffer.from` leaves it out (D-419).
  - `loneSurrogate`, `halfCharacter` and `codePointName` in `core-util/src/lone-surrogate.ts`: half of a surrogate pair in a text, what an error says of it, and a character as `U+2019`. `wholeCharacters` in `connectors/src/base.ts` throws for one in a value filled from the message's variables, and `attemptSend` there is `tryCatch` for a send, which makes that (`UnsendableError`) an ERROR no queue retries (D-419); `isUnsendable` tells one after a `tryCatch`, which drops its class.
  - `settleWithin` in `core-util/src/settle-within.ts`: wait for work to end either way, but no longer than a time or until a signal, and whether it did. `settleUnlessAborted` there is the same without a time: a stop's wait for what it took, which a halt ends.
  - `surviveConnectionLoss` in `core-util/src/survive-connection-loss.ts`: for every `pg.Pool` of a process that must keep running. Without it, a connection that breaks while a transaction has it ends the process (#699).
  - `receivedContent` in `engine/src/pipeline/message-processor.ts`: the rows that are stored of a message before anything runs, for the pipeline and for a channel that answers on receipt. `ReceiptQueue` in `engine/src/runtime/receipt-queue.ts` runs what such a channel has stored (D-501); `WokenQueue` in `woken-queue.ts` beside it is its start, wake, sleep and stop, for any queue whose work is in the store. And `waitsOnReceipt` in `server/src/db/schema/connector-messages.ts` is the SQL condition for a message that waits in it.
  - `parseStoredVariables`, `sendFailureReason` and `reportUnsaved` in `engine/src/pipeline/` (a destination's stored variables, the text for a send that failed, and store writes that can no longer fail the message): the pipeline, the queue consumer and crash recovery use them. `variableNames` in `connectors/src/base.ts` is the names `fillVariables` looks up, and `globalsNamed` in `engine/src/sandbox/script-compiler.ts` which of some globals a compiled script names (D-343).
  - `planDestinations`, `nextNumber` and `connectorLookup` in `server/src/lib/destination-numbers.ts`: which destinations a request's are, the numbers of the new ones, and the row a filter or transformer is for. `planImport` in `import-destinations.ts` beside it is the same for an imported file. A destination keeps its `metaDataId`, and nothing gives a number out twice (D-348). `MessageService.isForItsNumber`, and the SQL condition of that name that `dequeue` uses: whether a stored message is for the destination that has its number now.
  - `lockReprocessing` in `server/src/services/reprocess-claims.ts`: the first lock of a transaction that makes a new message of an old one or puts one back on a queue. `claimReprocess` there takes it and says whether the message may be reprocessed (D-680). `requireAllPermissions` in `permission.middleware.ts` is the guard for a route that needs more than one permission.
  - `deleteMessagesByIds` in `server/src/services/message-delete-helper.ts`: the only delete of messages, but for `purge_deleted_channel` (migration 0029), which empties those of a deleted channel (D-389). It takes the rows that nothing works on and waits for no lock (D-372); `MESSAGE_CHILD_TABLES` there is every table a message has rows in.
  - `escapeRegex` in `core-util/src/escape-regex.ts`: a text as a regular expression that matches just it. `regexSchema` in `core-models/src/schemas/regex.schema.ts`: a pattern that compiles.
  - `hl7BatchMessages` in `core-util/src/hl7/hl7-batch.ts`: the messages of an HL7 batch, one at a time. `splitHl7Batch` there holds all of them, so never use it on what a source received (D-659).
  - `outlineHl7` and `outlineRows` in `core-util/src/hl7/hl7-outline.ts`: an HL7 text as messages, segments and values, each with the path a script reads it by, and `readablePieces` in `hl7-formatting.ts` beside it a value with its escapes read. `namedRows` in `web/src/lib/hl7-view.ts` adds the field names, which `scripts/hl7-names.mjs` writes to `hl7-names.ts` (D-578). `compareHl7` in `hl7-compare.ts` beside it is what differs between two messages, by path, and `splitAtDifference` in `text-difference.ts` what differs between two texts (D-646).
  - `indentJson` in `web/src/lib/indent-json.ts`: a stored JSON text laid out with every number, key and string as it is written. Parsing and writing it again would change them (#838).
  - `storedLines` and `showControls` in `web/src/lib/stored-text.ts`: a stored text by lines of any line end, and with its control characters made visible; `laidOut` there gives JSON a line for each value. `LongText` in `web/src/components/messages/LongText.tsx` shows a long value in steps, and `useCopyText` in `web/src/hooks/use-copy-text.ts` copies a text and says whether that worked.
  - `trimEndOf` in `core-util/src/trim-end-of.ts`: a text without given characters at its end, in time that follows its length. Lint fails a `replace` with a pattern such as `/0+$/`, which takes time that grows with the square of a run.
  - `storageRefusal` and `shouldStoreContent` in `server/src/lib/storage-mode.ts`: why a channel cannot do its work with what its storage mode keeps, for deploy and the Mirth importer, which content a mode keeps, and which of it is only for people to read (`isReadOnlyContent`). `batchRefusal` in `batch-source.ts` beside it is the same for batches, and `replyRefusal` in `reply-refusal.ts` for an answer on receipt that needs a script (D-583).
  - `compileChannel` in `server/src/lib/channel-program.ts`: a channel compiled, as plain data. `runChannelScript` and `destinationScriptRunner` in `channel-scripts.ts` beside it run its scripts outside the pipeline, and `message-outcome.ts` there says what a source and a sender are told of a message.
  - `inTurn` in `server/src/lib/channel-turns.ts`: what deploys, undeploys, deletes or purges a channel, one after the other. The pruner's schedule takes turns with it too, under its job's name.
  - `changeSettings` in `server/src/services/pruner-schedule.ts`: the transaction for a write of `system_settings`, which changes the job queue's schedule with a pruner setting (D-456). `SettingsService` writes through it; write a setting through that service. `scheduleProblem` in `server/src/lib/queue.ts`: why the job queue refuses a time, or null, by the queue's own check (D-457).
  - `recordFailedAttempt`, `stillAsChecked`, `changedSince` and `lockedOutError` in `server/src/lib/account-lock.ts`: the count of wrong passwords and the lock, for every prompt that asks for the account's password, and the condition of the UPDATE that acts on a checked one (D-415). `checkOwnPassword` in `own-password.ts` beside it is the check of a signed-in person's own password, with that count.
  - `signValue` and `readSignedValue` in `server/src/lib/signed-value.ts`: a value that a browser keeps and brings back, signed for one purpose, with an end. `single-sign-on-cookies.ts` beside it is their cookies (D-633).
  - `beginSignIn`, `finishSignIn` and `issuerProblem` in `server/src/lib/oidc.ts`: the only code that talks to a sign-in provider, with the checks that `openid-client` leaves out. `providerErrorInfo` there logs a failure with why, in messages only: the library's causes can hold a token. `removeLinks` in `server/src/services/identity.service.ts` is for a change that cuts an account off from its links. `startProvider` in `server/test/oidc-provider.ts` is a provider in the test process (D-633).
  - `CopyableText` in `web/src/components/common/CopyableText.tsx`: a short text for a person to take elsewhere, with its copy button.
  - `requireRecentCheck` and `requireRecentCheckWhen` in `server/src/middleware/recent-check.middleware.ts`: for a route that gives someone access or lets the caller act as someone else, after its validator (D-631). `role-access.test.ts` fails on such a route without it. In the web, `apiFetch` asks for the password, or for a sign-in at the provider (`use-provider-check.ts`, D-634), and sends the request again, so a page does nothing for it.
  - `builtDataType` in `core-models/src/scripting/outbound-type.ts`: the data type a transformer sends when it has an outbound template, or null. `routedDataType` in `server/src/lib/outbound-template.ts`: what the source hands on, so what destinations and the postprocessor read; never take the channel's inbound type for those. `readOutboundTemplate` there reads one template and `outboundTemplatesOf` those of a channel, or throws why not (D-521).
  - `GlobalChannelMap` in `engine/src/runtime/global-channel-map.ts` is the in-memory script map; `GlobalMapProxy` keeps its entries in one rather than its own `Map`. `runWithSharedMaps` in `shared-maps.ts` beside it is the one way to run a script on them: it takes the script's turn, gives it a copy and writes its changes back (D-573).
  - `getString`, `getBoolean`, `getNumber`, `numberOrReference`, `getNestedRecord`, `toRecordList`, `stringList` and `stringEntries` in `server/src/services/mirth-xml.ts`: reads of a parsed Mirth export. `sourceGroup` and `destinationGroup` there read the settings every source or destination has, under the name Mirth 3.0 gave the group too. `mirth-elements.ts` beside it lists filter rules and transformer steps, those in an Iterator too, and has `failingScript` for one that cannot run here and `linesAfter` for text from outside in a comment; `mirth-steps.ts` converts them, `mirth-iterator.ts` an Iterator and what is in it (D-523), `mirth-rules.ts` a Rule Builder rule, `mirth-whole-text.ts` the text that Mirth compares when a field has several values (D-524), `mirth-mapper.ts` a Mapper step, `mirth-message-builder.ts` a Message Builder step (D-522), `mirth-outbound.ts` an outbound template and what Mirth converts by itself (D-521), `mirth-expression.ts` a Mirth expression as a path, text or script, or why not, with `mirth-fields.ts` for the message field it names, and `mirth-regex.ts` a Java regular expression, `convertPattern` one that stands alone (D-520), `mirth-connectors.ts` says which connector a Mirth one becomes, `mirth-references.ts` which `${...}` GalvaniGraph fills, `mirth-answer-wait.ts` how long a sender waits, `mirth-import-report.ts` what a person reads of each channel in the preview and the result (#848), and `mirth-not-carried.ts` holds the settings with no equivalent here (D-361), but for those of an HTTP or TCP connector, which `mirth-http.ts` and `mirth-tcp.ts` map, of a Database Reader (`mirth-database-reader.ts`) or a database URL (`mirth-database-url.ts`, D-426, whose `urlVendor` says which database one is of, and `mirth-sqlserver-url.ts`, D-592), of a data type (`mirth-data-types.ts`), and of a source, queue or channel as a whole (`mirth-running.ts`) (D-421). `convertChannel` in `server/test/mirth-channel.ts` imports a channel with one connector's settings for a test.
  - `convertScripts` in `server/src/services/mirth-script/convert-script.ts`: Mirth scripts that share their variables as GalvaniGraph's, with `notConverted(...)` for each piece whose meaning is not certain (D-533). `convertedRules`, `convertedSteps`, `convertedScript` and `joinedDraft` in `mirth-scripts.ts` above it are what the importer calls. `mirthDraftText`, `readMirthDraft`, `isOpenMirthDraft`, `acceptMirthDraft`, `notConvertedCount` and `mirthDraftRefusal` in `core-models/src/scripting/mirth-draft.ts` are the only code that knows how a draft is written in a script's text (D-532). `draftRefusal`, `openDrafts`, `acceptedDrafts` and `withScriptsFromHere` in `server/src/lib/mirth-drafts.ts` are the same for a whole channel, and `script-names.ts` beside it is what a message calls each script of a channel. `openDraftsText` in `web/src/lib/open-drafts.ts` counts them as the editor holds them.
  - `PERMISSION_CATALOG`, `foldGrants`, `can` and `holdsPermission` in `core-models/src/authz/` (D-310): what each permission is and where it may be held, how assignments combine, and the one permission check. Lint fails `permissions.includes` anywhere else.
  - `routeTemplate` in `server/src/lib/route-template.ts`: the pattern of the route a request reached, or null, for the refusal audit (D-314). `trackRoute` there, installed before the routers, follows a request to the last route it reached, for the HTTP metrics' label (D-406).
  - `listen`, `closeServer`, `deleteTestChannel`, `madeUpChannelIds`, `trackRecords`, `WAIT`, `waitForBlocked`, `heldTransactions`, `lookedTwice`, `signInByPassword` and `renewalStatus` in `server/test/integration/_setup.ts`: the integration suites' HTTP server, its close when the setup may have failed, the removal of a channel the suite made with its partitions and messages, and the ids of a suite that stores messages without making a channel (a run that leaves any of these behind fails, #615, #627), a wait for the events and audit records that nobody waits for, ahead of a comparison of whole tables (#944), the one limit of a wait (`expect.poll` has it from the suite's config), waiting until a statement is blocked (D-356), transactions a test keeps open to hold locks, long enough for a queue to have been polled twice, and a session opened with a password and what its renewal answers.
  - `noDeadline` in `engine/src/pipeline/__tests__/support/no-deadline.ts`: the signal a pipeline test gives a message. Never one with a time in it: each script has its own limit, and the signal is only a halt's (#496).
  - `UNIT_WAIT` in `packages/test-limits.ts`: the limit to pass to `vi.waitFor` in a unit test, whose own is one second (D-540). `expect.poll` in `connectors`, `engine`, `server` and `web`, and `waitFor` and `findBy` of a component test, have the same limit already. Lint fails a `vi.waitFor` without a limit, and options on a component test's wait; a test about how soon something happens disables that rule and says so.
  - `CORPUS` in `connectors/src/__tests__/fidelity/hl7-corpus.ts`: the made-up HL7 messages that have to survive the engine unchanged. An HL7 message that was misread gets a line there. `checkRandom`, `dice` and `FIRST_SEED` in `packages/test-random.ts`: a test on random input, with another seed in each run, which a failure prints and `RANDOM_SEED` sets. `seededRandom` in `core-util` is its source of numbers. A random test that fails on code you did not touch has found a defect (D-657).
  - `postUnfinishedBody` in `server/test/unfinished-body.ts`: the status a route answers before it has read the body. A large `fetch` body races the reset of a server that closes without reading it (#254, #507).
  - `loadUserStanding` in `server/src/lib/principal.ts`: a user, whether they may act, and their folded grants, in one query. `authenticate` and sockets read a user through it; login and refresh through `queryUserStanding` beside it, on the transaction that opens the session (D-415). `GrantService` in `server/src/services/grant.service.ts` is the only writer of roles and assignments, and holds the last-admin check. `lockAccess` there is the access lock (D-333): a change that gives access or takes it away takes it before it checks its actor and before any lock after it in the plan's order, through `lockAccessFor`, which reads the route's permission again. Unit tests fake the resolver with `standingFor` in `server/test/standing.ts`.
- No speculative generalization — design for today's requirements, not hypothetical futures
- If you find yourself saying "this might be useful later" — stop and don't build it

### KISS (Keep It Simple, Stupid)

The simplest solution that works correctly is the best solution.

- Prefer boring, obvious code over clever code
- Minimize indirection — a reader should understand the flow without jumping through 5 files
- One clear way to do things, not multiple overlapping approaches
- If a solution needs a paragraph to explain why it's better, it's probably not

### Security First

- **No raw SQL** — Always parameterized queries via Drizzle ORM
- **No `eval()`, `new Function()`** — User code runs only in the engine sandbox (hardened `node:vm`, for channels in child processes of the server, see `packages/engine/src/sandbox/README.md`)
- **No credential logging** — Never log passwords, tokens, API keys, or PHI in plain text
- **Input validation at every boundary** — API endpoints, WebSocket messages, file uploads, user scripts
- **XSS prevention** — React handles this by default; never use `dangerouslySetInnerHTML`
- **CSRF protection** — JWT in Authorization header, not cookies
- **Rate limiting** — On auth endpoints and any public-facing routes
- **Principle of least privilege** — RBAC enforced at the API layer, not just the UI
- **One guard for the API** — `routes/index.ts` runs `authenticate` once for every router mounted below it; a router never adds its own, and a new route needs `requirePermission` as its first handler, before any validator. A public route goes above the guard and into `PUBLIC_ROUTES` in `routes/__tests__/api-routes.ts` with its reason (D-299); a route that acts only on the caller's own session, password or preferences goes into `SESSION_ONLY_ROUTES` there. `role-access.test.ts` fails on any other route without a guard first. A refusal goes through `deny()` in `permission.middleware.ts`, which answers and records it (D-314)

---

## Working Agreement

Michael tests this project by hand, and it is too big for that. Every change you make should reduce what he has to click through, not add to it.

1. **Prove it, don't claim it.** "Done" means you ran the checks in the verification matrix below for what you touched and they passed. Say which commands you ran. A passing typecheck is not a test.
2. **Finish with a verdict.** End a task with the `verify-and-finish` skill: **DONE** (verified), **NEEDS YOU** (verified except for a named step only a person can do) or **NOT DONE** (what failed and why). Never leave the user to discover that something wasn't checked.
3. **A bug gets a failing test first.** Reproduce it in a test, watch it fail, then fix it. The test stays.
4. **A new flow gets an automated check.** UI: a `pnpm shots` page and, for a multi-step flow, a Playwright spec in `e2e/`. Server: a route test, plus an integration test when it touches SQL.
5. **Small, reviewable steps.** One concern per commit. Don't mix refactors with behaviour changes.
6. **Ask before anything you can't undo**: production data, force pushes, deleting branches, publishing.
7. **Keep the docs true.** If you change a command, a rule or a decision, update this file, `docs/progress/` and any doc that names it in the same change. User pages that restate code are checked by docs guards in `packages/server/src/__tests__/docs/`, which run in `pnpm gate`: `docs/user/connector-reference.md` must list every connector type with the right directions and section headings, and `docs/user/access-control.md` must carry the role matrix exactly as the role seed grants it. `role-access.test.ts` checks that each PHI or destructive endpoint is guarded by the permission that matrix names, and `test/integration/route-walk.itest.ts` signs in as each role against Postgres and checks every route lets it through exactly when it holds the guard's permission. `docs/user/capabilities.md` is the one place a capability's status lives (D-279): when you ship, change or decide against a capability, update its row, and when you add a ROADMAP item, add or cite a row, because its guard fails on an open ROADMAP item no row cites, a Yes with no gate or CI test, and a No with no plan. When a guard fails, fix the page, not the guard.
8. **Security defects go to an advisory, not an issue.** A defect where the code protects less than the docs or config promise, and an outsider or a lower role can use it (a route serving PHI without its permission check, a sandbox escape, a TLS or host-key check that fails open, a revoked session that still works), goes to a draft GitHub security advisory as `SECURITY.md` says. The agent drafts it and tells Michael. The fix lands through a normal pull request, because GitHub runs no CI on an advisory's private fork. Its branch, commits, tests and description say what now behaves differently, not how the old behaviour could be used, and don't cite the draft. Publishing or closing the advisory is Michael's call. Design limits and defaults ("no MFA", "no per-channel scope") are documented and filed publicly. A finding that is already public stays public, and the docs carry its mitigation until the fix ships.

## Verification Matrix

Run what matches the files you touched. `pnpm gate` runs build, lint and every package's tests with coverage minimums. On a pull request, CI runs the same steps but only the jobs and package tests the diff needs: a docs-only change runs just the tests that read the changed docs. A push to `main` runs everything. [`docs/ops/ci.md`](docs/ops/ci.md) lists what runs when; `node scripts/ci/classify-changes.mjs origin/main` shows it for your branch. A pull request is green when the `ci-ok` check passes; branch protection on `main` requires it.

| You changed | Run | Also |
|---|---|---|
| Anything | `pnpm gate` | |
| `packages/web` UI | `pnpm shots --only <pages>` with `pnpm dev:web` running | Look at the light, dark and phone images (`create-ui` skill) |
| A multi-step UI flow | `pnpm test:e2e` (needs Postgres, migrated and seeded, in a database that the integration suites have not used: they leave accounts in theirs, and the seed creates `admin` only where there are none, D-705) | Add or extend a spec in `e2e/`. Spec files run in parallel against one database, so a spec uses rows with names of its own and puts back any server-wide setting it changes (D-289). A step waits on a condition (`await expect(...)`), never a fixed sleep or an `if (await x.isVisible())` guard; lint fails both (D-293) |
| `packages/server/src/db/schema` | `pnpm db:generate`, commit the migration | `pnpm test:integration` against Postgres. A migration that adds or changes a field a channel deploys with must also update the stored deployments in `channel_deployments`, or raise `DEPLOYMENT_FORMAT` in `deployment-record.service.ts`: a restart deploys those records, not the channel tables (D-328) |
| SQL, queues, pruning, partitions | `pnpm test:integration` | What names several message tables names first the one that `create_channel_partitions` locks first, or it deadlocks with a new channel (D-434). Add it to `partition-lock-order.itest.ts`. A list that the API gives in pages or cuts off at a limit ends its order with what is unique, mostly the id (D-437). Add it to `paged-order.itest.ts` |
| Engine pipeline or a connector | The package's tests (`pnpm --filter @galvanigraph/engine test`) | A real-message E2E suite in `packages/connectors/src/__tests__/e2e/` for protocol changes. For a connector, `pnpm --filter @galvanigraph/connectors test:integration` with the compose `test` profile up (CI job `connector-integration` runs it, D-273, and `database-mysql` once more against MariaDB). SQL Server has a profile of its own, `test-sqlserver`, and starts only for someone who accepts Microsoft's licence with `MSSQL_ACCEPT_EULA=Y` (D-588) |
| A connector's type, direction or properties | `pnpm --filter @galvanigraph/server test` (the docs guards) | Update `docs/user/connector-reference.md`; for a new connector, work through "Adding a connector" below |
| A role, a permission, or the permission a route checks | `pnpm --filter @galvanigraph/server test` (the access guard and `role-access.test.ts`), then `pnpm test:integration` (`route-walk.itest.ts`) | Update `docs/user/access-control.md`; add a PHI or destructive endpoint to `ENDPOINTS` in `role-access.test.ts` |
| Throughput or memory | `pnpm soak` (see `docs/ops/soak-test.md`) | Compare with the recorded baseline |
| The Mirth importer, or behaviour a migrated channel relies on | `pnpm test:scenarios` (needs Postgres and the test containers, see `docs/testing/migration-scenarios.md`) | Compare the score with the last recorded one; nothing that passed may fail |
| `.github/workflows/ci.yml` or `scripts/ci/` | `pnpm test:ci` | Update `docs/ops/ci.md` when what runs changes |
| Docs only | Check the commands and paths you mention exist | |

If a check can't run in your environment (no Postgres, no browser), say so in your verdict. Don't mark it passed.

---

## Testing Requirements

Tests are mandatory, not optional. This is healthcare software.

### Rules

1. **Every new function/module gets tests.** No exceptions. Write tests alongside implementation, not as an afterthought.
2. **Test behavior, not implementation.** Tests should survive refactoring. Test what a function does, not how it does it.
3. **Aim for 95% branch coverage in code you write or change.** The gate enforces lower, per-package minimums (below), because several packages are well short of the target. Those minimums only move up.
4. **Test the unhappy path.** Error cases, edge cases, invalid inputs, timeouts, and failures matter more than the happy path.
5. **No mocking of things you own.** If you need to mock your own service, the design is wrong. Mock external boundaries (DB, network, filesystem).
6. **Tests must be fast.** Unit tests should run in <100ms each. Use in-memory or faked dependencies.
7. **Test names describe behavior.** `it('returns error when channel ID is invalid')` not `it('test1')`.

### Coverage Minimums

`pnpm gate` fails a package whose coverage drops below these. Each sits one point under what that package measured when its numbers were last raised. When your change raises a package's coverage, raise its numbers in `packages/<name>/vitest.config.ts` and here. Never lower one to get green: add the missing tests.

| Package | Statements | Branches | Functions | Lines |
|---|---|---|---|---|
| engine | 96 | 92 | 97 | 97 |
| core-util | 95 | 89 | 96 | 97 |
| connectors | 96 | 93 | 95 | 97 |
| server | 74 | 73 | 76 | 75 |
| core-models | 79 | 87 | 90 | 79 |
| web | 83 | 82 | 78 | 84 |

The server number is low because the controllers, `engine.ts` and several services have few unit tests (the Postgres integration and Playwright suites exercise some of that code but are not counted here). The web number is low because most pages have no component tests of their actions and dialogs. Raising both is on `docs/progress/ROADMAP.md`.

### Test Structure

```bash
pnpm test                             # Run all tests
pnpm test:coverage                    # Run with coverage report
pnpm vitest run src/path/to/file.test.ts  # Single test file
pnpm --filter @galvanigraph/engine test  # Test a specific package
```

### What To Test

- **Services:** All Result<T> return paths (success and every error variant)
- **Validators:** Zod schemas with valid, invalid, and edge-case inputs
- **Pipeline:** Message flow through filter → transform → route with various statuses
- **Sandbox:** Script execution, timeout enforcement, map isolation
- **Connectors:** Protocol-specific behavior (frame parsing, connection lifecycle, retry)
- **API routes:** Auth enforcement, RBAC, input validation, response format

---

## Target Stack

- **Runtime:** Node.js (latest LTS)
- **Language:** TypeScript (strict mode)
- **Backend:** Express
- **Database:** PostgreSQL only (deliberate design choice — no multi-DB support)
- **ORM:** Drizzle ORM
- **Frontend:** React 18+ with Vite
- **UI Library:** Material UI 6
- **State:** TanStack Query + Zustand
- **Validation:** Zod
- **Testing:** Vitest
- **Logging:** Pino (pino + pino-http)
- **Errors:** standardize-error (npm: `stderr-lib`) + Result<T> pattern
- **Code Editor:** Monaco Editor (@monaco-editor/react)
- **Monorepo:** pnpm workspaces

## Development Commands

```bash
pnpm install                          # Install all dependencies
pnpm dev                              # Run all packages in dev mode
pnpm dev:server                       # Run only server
pnpm dev:web                          # Run only web UI
pnpm build                            # Build all packages
pnpm lint                             # ESLint across all packages and e2e/ (--max-warnings 0), then typecheck:tests; run pnpm build first
pnpm lint:fix                         # ESLint with auto-fix
pnpm typecheck:tests                  # Type-check test files, configs and e2e/ (each package's tsconfig.test.json; needs pnpm build)
pnpm gate                             # build + lint + tests with coverage (what CI runs)
pnpm test                             # Run all tests
pnpm test:coverage                    # Run with coverage
pnpm shots                            # Screenshot web pages against a fake API (needs pnpm dev:web)
pnpm test:scenarios                   # Mirth migration scenario suite and score (needs SCENARIO_DATABASE_URL)

# Single package
pnpm --filter @galvanigraph/server dev
pnpm --filter @galvanigraph/engine test

# Single test file
pnpm vitest run src/path/to/file.test.ts

# Database (Drizzle)
pnpm db:generate                      # Generate migration from schema changes
pnpm db:migrate                       # Apply migrations
pnpm db:studio                        # Open Drizzle Studio GUI
pnpm db:seed                          # Seed database

# Docker
pnpm docker:up                        # Start Postgres + services
pnpm docker:down                      # Stop containers
pnpm docker:reset                     # Reset volumes and restart
```

---

## Coding Standards

Follow **mission-critical-ts** standards strictly. Full standards are in `docs/standards/`:

- [`docs/standards/CodingStandard.md`](docs/standards/CodingStandard.md) — TypeScript rules for mission-critical systems
- [`docs/standards/LoggingStandard.md`](docs/standards/LoggingStandard.md) — Structured logging, correlation, audit trails
- [`docs/standards/ReferenceConfigs.md`](docs/standards/ReferenceConfigs.md) — tsconfig, ESLint, utility type reference

Key rules:

- No `any` (use `unknown` + type guards)
- No enums (use const objects + `as const`)
- No `var` (use `const` by default, `let` only when needed)
- No recursion (rewrite as iterative with explicit stacks)
- No `throw` for control flow — Result<T> pattern mandatory for all services
- All async operations need timeouts (30s default, AbortController)
- All promises explicitly handled (no floating promises)
- Input validation at all boundaries (Zod)
- Branded types for domain primitives (`ChannelId`, `ConnectorId`, `MessageId`, `UserId`)
- Functions ≤40 lines, ≤4 parameters, single responsibility
- Immutability by default (`readonly`, `ReadonlyArray<T>`, `ReadonlyMap<K,V>`)
- Exhaustive switch with `default: assertUnreachable(x)`
- Explicit function return types
- Cyclomatic complexity ≤10
- Comments, doc comments included, say only what the code and types cannot: a reason, an outside fact, a deliberate oddity, or a caller rule. No comment that repeats a name, a type or the code (D-327)
- The copies in `docs/standards/` are what applies here. Their upstream is the mission-critical-ts project (see Related Projects).

---

## Architecture Patterns

### Backend: 4-Layer Architecture

```
Router → Controller → Service → Database (Drizzle)
```

- **Router** — Route definitions, validation middleware (Zod), auth guards
- **Controller** — Request/response handling, calls services, maps to HTTP status
- **Service** — Business logic, returns `Result<T>` (never throws), database queries
- **Database** — Drizzle ORM schema and queries

### Frontend: Component → Hook → API → Backend

```
React Component → Custom Hook (TanStack Query) → API Client (fetch) → Express API
```

### API Response Format

```typescript
// Success
{ success: true, data: T }
// Error
{ success: false, error: { code: string, message: string, details?: unknown } }
```

### Result<T> (via stderr-lib)

```typescript
import { tryCatch, type Result } from 'stderr-lib';

const result: Result<User> = await tryCatch(db.query.users.findFirst({ where: eq(users.id, id) }));
if (!result.ok) { return result; }
return { ok: true, value: result.value };

// All service functions return Result<T> — never throw
async function getChannel(id: ChannelId): Promise<Result<Channel>> { ... }
```

### Branded Types

```typescript
type ChannelId = BrandedString<'ChannelId'>;
type ConnectorId = BrandedString<'ConnectorId'>;

// Factory functions return Result<BrandedType>
const createChannelId = makeStringFactory<'ChannelId'>('ChannelId', (v) => uuidRegex.test(v));
```

### Const Objects (instead of enums)

```typescript
const CHANNEL_STATE = {
  UNDEPLOYED: 'UNDEPLOYED',
  STARTED: 'STARTED',
  PAUSED: 'PAUSED',
  STOPPED: 'STOPPED',
} as const;
type ChannelState = typeof CHANNEL_STATE[keyof typeof CHANNEL_STATE];
```

### Adding a connector

Start with the type lists in `packages/core-models/src/constants.ts` (`SOURCE_CONNECTOR_TYPES`, `DESTINATION_CONNECTOR_TYPES`). From there the compiler or a test names most of what is missing: the registry factory (`registry-types.test.ts`), the docs page (the docs guard), the destination dropdown label and the dashboard label, the deploy validation schemas of its directions (`SOURCE_SCHEMAS`, `DEST_SCHEMAS` in `packages/server/src/services/connector-validation.service.ts`), its Test Connection testers (`SOURCE_TESTERS`, `DEST_TESTERS` in `connection-test.service.ts` beside it, each given its settings by that schema, D-380), the settings an import may change without losing a stored credential (`packages/server/src/lib/stored-credentials.ts`, D-335), and its name and description in the catalog (`CONNECTORS` in `packages/server/src/services/extension.service.ts`, D-692), all typed by connector type. These places are keyed by a plain string, so nothing tells you when one is missing:

- Certificate-ID resolvers in `packages/server/src/services/connector-tls-resolver.ts` (`SOURCE_TLS_RESOLVERS`, `DESTINATION_TLS_RESOLVERS`), if the connector takes certificates from the store.
- Editor forms and defaults: `SOURCE_CONNECTOR_FORMS` in `packages/web/src/components/channels/source/ConnectorSettingsSection.tsx`, `DEST_CONNECTOR_FORMS` in `destinations/DestinationConnectorSettings.tsx`, and the defaults maps in both `connector-defaults.ts` files.
- The Mirth importer in `packages/server/src/services/mirth-import.service.ts`, if Mirth has an equivalent: the class and transport maps in `mirth-connectors.ts` beside it, and a case in the `extractConnectorProperties` switch. A connector missing from the maps imports as JAVASCRIPT with a warning. One with no case in the switch keeps Mirth's own property names, which the connector does not read, so its settings are lost on import. A setting the connector fills with `${...}` for each message goes into `PER_MESSAGE` in `mirth-references.ts`, or the import says it is filled at deploy only.
- The connector's property schemas in `packages/core-models/src/schemas/<type>-connector.schema.ts` (strict, D-274), used by deploy validation and the registry, and its rows in `SCHEMAS` in `packages/core-models/src/schemas/__tests__/connector-reference-docs.test.ts`, which checks the property tables in `docs/user/connector-reference.md` against them (every connector type).

---

## Agent Tooling

Lives in `.claude/` and is checked in, so every agent and teammate gets the same setup.

| What | Where | Does |
|---|---|---|
| `verify-and-finish` skill | `.claude/skills/verify-and-finish/` | Runs the matrix above and reports DONE / NEEDS YOU / NOT DONE |
| `write-tests` skill | `.claude/skills/write-tests/` | Which test layer to use and how to write it |
| `create-ui` skill | `.claude/skills/create-ui/` | Builds and screenshots UI in the visual language |
| Session start hook | `.claude/hooks/session-start.mjs` | In cloud sessions only, installs dependencies and builds core-models and core-util |
| Reminder hook | `.claude/hooks/schema-changed.mjs` | After an edit, reminds the agent what else must change: a migration after a schema edit, the connector reference after a registry edit |
| Permissions | `.claude/settings.json` | Allows the routine checks without prompts; denies force pushes, `rm -rf` and real `.env` files |

---

## Visual Language

The web UI follows [`docs/design/15-visual-language.md`](docs/design/15-visual-language.md). Use the `create-ui` skill for any page or layout change. In short:

- Colours and fonts come from `packages/web/src/styles/tokens.ts` through the MUI theme. Lint fails hex/rgb literals, inline font stacks and `window.confirm`/`alert`/`prompt` in `packages/web/src`.
- Status colours mean the same thing everywhere: decide the level with `lib/status.ts` and render it with `StatusChip`/`StatusDot`.
- A UI change isn't done until you've run `pnpm shots` and looked at the light, dark and phone images of the pages you touched.

---

## TypeScript Configuration

All packages extend the base tsconfig with these strict settings:

```jsonc
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitReturns": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitOverride": true,
    "exactOptionalPropertyTypes": true,
    "forceConsistentCasingInFileNames": true,
    "isolatedModules": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true
  }
}
```

---

## Module Structure

```
galvanigraph/             — repository root (the GitHub repository is still named mirthless)
├── packages/
│   ├── core-models/     — Shared TS types, Zod schemas, branded types
│   ├── core-util/       — Shared utilities (HL7 parsing, serialization, date helpers)
│   ├── engine/          — Message processing: channel runtime, routing, queuing, sandbox
│   ├── connectors/      — Protocol adapters (tcp-mllp, http, file, sftp, database, dicom, fhir, smtp, email, js, kafka, amqp)
│   ├── server/          — Express API, auth, channel deployment, config management
│   ├── web/             — React + MUI admin: channel editor, message browser, dashboard
│   ├── test-limits.ts   — How long a unit test, and a wait in one, may take
│   └── test-random.ts   — Random input for a unit test, by a seed that a failure prints
├── e2e/                 — Playwright specs (`pnpm test:e2e`)
├── docker/              — Dockerfiles, Compose (development and production), nginx
├── docs/design/         — Design documents and dated analyses (00-18)
├── docs/ops/            — Deployment, TLS, backup, upgrade, soak test
├── docs/progress/       — Roadmap, decisions
├── docs/standards/      — Coding, logging, and config standards
├── docs/testing/        — Manual test scenarios
├── docs/user/           — User documentation (connector reference, quickstart, scripting API)
├── scripts/             — DB init, benchmarks, soak test, screenshots (`scripts/shots`)
├── .claude/             — Agent skills, hooks and settings (see Agent Tooling)
├── reference/           — Mirth Connect source + code samples (git-ignored)
└── pnpm-workspace.yaml
```

## Related Projects

These live on Michael's Windows machine under `C:\Users\mhobb\WebstormProjects\`. They are not in this repository, so a cloud session or another contributor cannot read them; everything this project needs from them is already here.

| Project | Folder | Used For | In this repository as |
|---|---|---|---|
| **fullstack-template** | `fullstack-template` | Base monorepo structure, Express patterns, React+MUI, auth, Drizzle | The package layout |
| **mission-critical-ts** | `mission-critical-ts` | Coding standards (apply strictly) | `docs/standards/` |
| **standardize-error** | `_published\standardize-error` | Error normalization | npm dependency `stderr-lib` |
| **dcmtk.js** | `dcmtk.js` | The first DICOM connector | No longer used: the connector runs on `dcmjs-dimse` |

## Reference Source

The original NextGen Connect source is at `reference/connect/` for architecture study. This is a spiritual remake — we keep the core concepts but redesign everything for Node.js. Do not replicate Connect's Java patterns, XML config formats, or API quirks.

## Progress Tracking

**You MUST actively maintain these docs during every session:**

| Doc | Purpose | When to Update |
|-----|---------|---------------|
| [`docs/progress/ROADMAP.md`](docs/progress/ROADMAP.md) | What's planned, not started | Check off items as they ship, add new items as they emerge |
| [`docs/progress/decisions/`](docs/progress/decisions/) | Why we chose X over Y | Add a file whenever a non-obvious architectural or design choice is made |

**Do NOT duplicate what git tracks.** These docs capture what git cannot: plans and rationale. What was built, what was checked and what was left out go in the pull request description, not a log file (D-291).

A decision is a file of its own, `docs/progress/decisions/D-NNN.md`, which starts with `# D-NNN: ` and what was decided. Take the next number after those in the folder. The branch that merges second renumbers its decision and every place that cites it. [`DECISIONS.md`](docs/progress/DECISIONS.md) has most of the older ones, and is closed.

Do not make a file that every change adds to: GitHub does not merge two additions at the same place, so each merge would put every other open pull request in conflict (D-593). An upgrade note is a file of its own too, `docs/ops/upgrade-notes/<issue>-<few-words>.md`. The SRS README takes no counts, and its change log only what the developer accepted, deferred or rejected.

When a decision sets how the app should behave, update or add the SRS row at decision time, in the same change as the decision record, even if the build comes later: add a row or reword a Proposed one, and supersede an Accepted one with a new ID, as the conventions in [`docs/srs/README.md`](docs/srs/README.md) say, which also say who may accept a row. The row's source note cites the decision; the decision record keeps the why.

Git is the source of truth for what changed and when. Use `git log` for that, not STATUS.md.

## Diagrams

When creating diagrams, use **Mermaid** format with dark-mode-friendly colors.

## GitHub

- CLI on Michael's Windows machine: `"/c/Program Files/GitHub CLI/gh.exe"`. Elsewhere use `gh` from the PATH, or the GitHub tools the session provides.
- Account: MichaelLeeHobbs

## Factory profile

```
tracker: github-issues
host: github MichaelLeeHobbs/mirthless
risk gate: note
```

`risk gate: note` is Michael's decision of 2026-12-23 and holds until the first release: a session merges a change that hits a risk flag on its own, with the `Risk:` line in its description. The change that makes the first release sets it back to `ask`.
