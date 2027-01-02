# Connector reference

A connector is the part of a channel that talks to the outside world. A source connector receives messages into a channel; a destination connector sends them out.

Every property below is the key the connector reads from the channel's saved properties. Where the channel editor has no control for a key, the notes say so: set it through the REST API or in a channel export you import.

## Connectors at a glance

| Connector | Source | Destination | Covers | Transport security | Auth | Mirth equivalent |
|---|---|---|---|---|---|---|
| [TCP_MLLP](#tcp_mllp) | Yes | Yes | HL7 v2 (or other text) over TCP with MLLP or custom frame bytes | Optional TLS from raw PEM in a `tls` block, set through the API or an import (no editor control). A source `tls` block missing its cert or key fails the deploy; the check in [tls-and-phi.md](../ops/tls-and-phi.md#check-tls-is-on) confirms a listener speaks TLS | Mutual TLS only; no other sign-in | TCP Listener / TCP Sender |
| [HTTP](#http) | Yes | Yes | HTTP and HTTPS requests in either direction | `scheme` HTTPS with certificates from the certificate store. An HTTPS source with no server certificate refuses to deploy. A destination verifies the server certificate by default | Source: Basic, Digest or bearer token, client certificates. Destination: Basic, Digest, OAuth2 client credentials, custom headers, client certificate | HTTP Listener / HTTP Sender |
| [FILE](#file) | Yes | Yes | Local disk and OS mounts only. No SMB, S3, FTP or WebDAV | None in the connector; protect the mount | Only directories under `FILE_CONNECTOR_ROOTS`, never the server's own; then the server process's file permissions | File Reader / File Writer |
| [SFTP](#sftp) | Yes | Yes | Files on a remote SFTP server | SSH, with host key checking on by default; an empty `hostKey` refuses to deploy while it is on | Password or private key | File Reader / File Writer with the sftp scheme, imported automatically by the Mirth importer |
| [DATABASE](#database) | Yes | Yes | PostgreSQL, MySQL/MariaDB and Microsoft SQL Server. No Oracle | `tls` flag; when on, the server certificate and its host name are verified | Database username and password | Database Reader / Database Writer |
| [JAVASCRIPT](#javascript) | Yes | Yes | Whatever a sandboxed script can produce or reach through the script bridges | Not applicable (runs in the server) | Not applicable | JavaScript Reader / JavaScript Writer |
| [CHANNEL](#channel) | Yes | Yes | Another GalvaniGraph channel on the same server | Not applicable (in memory) | Not applicable | Channel Reader / Channel Writer |
| [DICOM](#dicom) | Yes | Yes | DICOM C-STORE in and out | No TLS | None. The listener accepts any calling and called AE title. Files only under `FILE_CONNECTOR_ROOTS` | DICOM Listener / DICOM Sender |
| [EMAIL](#email) | Yes | No | Reading a mailbox over IMAP or POP3 | `secure` (TLS from the start), on by default, or `requireTLS` (STARTTLS required); a CA from the certificate store | Mailbox username and password | none (Mirth Connect has no email reader connector) |
| [SMTP](#smtp) | No | Yes | Sending email only | `secure` (implicit TLS) and `requireTLS` (STARTTLS required); both off by default; a CA from the certificate store | Optional username and password | SMTP Sender |
| [FHIR](#fhir) | No | Yes | Posting a message that is already a FHIR R4 resource. No HL7 v2 to FHIR mapping | HTTPS when `baseUrl` is https, with the Node trust store | None, Basic, bearer token or API key header | FHIR Sender (commercial extension in Mirth) |
| [KAFKA](#kafka) | Yes | Yes | Kafka topics | `useTls` with a CA and client certificate from the certificate store | SASL PLAIN, SCRAM-SHA-256 or SCRAM-SHA-512, or client certificate | none |
| [AMQP](#amqp) | Yes | Yes | AMQP 0-9-1 brokers such as RabbitMQ | `useTls` with a CA and client certificate from the certificate store | Broker username and password, or client certificate | none |

Each type's property schemas are in `packages/core-models/src/schemas/<type>-connector.schema.ts` (Kafka and AMQP share `queue-connector.schema.ts`; their delivery guarantees are in D-266).

A connector's properties are checked when the channel deploys. Every type rejects a key its table below does not list, or a value of the wrong type, so a misspelled key fails the deploy instead of being ignored. The exceptions are keys this app's own editor or Mirth importer once saved and nothing reads, which are dropped, and old value spellings, which are mapped; `docs/ops/upgrade.md` lists them per type. A test (`packages/core-models/src/schemas/__tests__/connector-reference-docs.test.ts`) fails when a table and its schema list different keys.

### Test Connection

**Test Connection** checks the settings in the form as a deploy checks them, with the references to the configuration map filled, and answers with the deploy's reason when a deploy would refuse them (D-380). So the rest of the form has to be filled in before a connection can be tested. Scripts are not compiled. It takes `channels:deploy` on the channel; someone who holds it on some channels only has to save a new channel first. It then connects, gives up after 10 seconds (40 at most, for a MySQL server that stops answering after the sign-in), and sends no message:

| Connector | What is tested |
|---|---|
| TCP_MLLP and DICOM destinations, EMAIL | A TCP connection. No TLS and no sign-in. |
| HTTP destination | A `HEAD` request. With `scheme` HTTPS it uses the certificates from the store. It is sent without `auth`, the headers and the parameters, so any answer passes, a 401 or another error status too; a redirect does not. It fails where every send would: a URL that is not `https://` with `scheme` HTTPS, or a `${` without its `}`. |
| HTTP source with `scheme` HTTPS | A TLS handshake on the server itself, with the certificate and its key. |
| Other HTTP sources, TCP_MLLP and DICOM sources | The settings only. A listener connects to nothing: its port is opened when the channel starts. |
| FILE | That the server can read the directory, and for a destination write to it. A directory that a destination would create has to be there. |
| SFTP | Sign-in, and that the remote directory is there. A destination creates one that is not. |
| DATABASE, SMTP | Sign-in. |
| FHIR | `GET <baseUrl>/metadata`, without the credentials. It fails where every send would, as with a user name or password in `baseUrl`. |
| KAFKA, AMQP | Sign-in, and that the topic, queue or exchange is there. A topic that holds `${...}` is not checked. |
| JAVASCRIPT, CHANNEL | The settings only. |

A `${...}` that names no entry of the configuration map is left as it is, as at a deploy, so an HTTP URL whose server is filled per message cannot be tested. Loopback, link-local and other reserved addresses are refused, which a deployed channel may reach (D-262). That is judged by the address the test connects to, also where a SQL Server sends it on to another server. Through a proxy, an HTTP or FHIR server whose name GalvaniGraph cannot look up is refused unless the operator allows those ([deployment](../ops/deployment.md#behind-an-outbound-proxy), D-701).

To have references filled you need `config_map:read`, or `channels:write` on the channel the test is for, because the form says which server gets the values. Without it, settings that hold a reference to the map are refused (403). Which entries were filled is recorded in the audit log, best effort (`CONFIG_MAP_READ`).

## Keys on every connector

### Every source

| Property | Required | Notes |
|---|---|---|
| `processBatch` | No | Off by default. Split an inbound HL7 batch into one message per `MSH` segment, processed in order. A message recorded with an error does not stop the ones after it, and the batch is an error to the source. A message that could not be recorded at all (the database is down) ends the batch, and the source treats it as it treats a message that was not recorded: a polling source reads it again, Kafka and AMQP up to `maxStoreAttempts` times, and MLLP and HTTP answer an error. Offered again, the messages before that one are processed and sent again; a sender that does not offer it again has the rest of the batch to send. A JavaScript source, which never offers a batch again, goes on with the next message. A batch in which a message holds U+0000 is not taken at all by a channel that stores raw content without encryption, because it could never be recorded (a JavaScript source loses only that message). A halt ends the message in flight, runs none after it, and the batch is not taken either, as for a message that was not recorded: a polling source, Kafka and AMQP offer it again at the next start, MLLP answers an error, an HTTP sender gets no answer because a halt closes its connection, and a JavaScript source ends each of the rest with an error. A halted batch is a warning in the log, without an alert. A destination that failed behind an early answer, or that is queued, for any message counts for the batch, as for a single message. The log says which messages were not recorded, and an alert is raised. The deploy refuses it where no message of a batch could ever be split: on a channel whose data type is not `HL7V2`, on a Database, DICOM or Email source (an email is split as it came, headers first), on a File source with `binary` on, and on an HTTP, Kafka or AMQP source that reads its content as `base64` (D-395). The Mirth importer sets it, and imports such a channel disabled; the editor has no field for it. |

A source that cannot poll, or that has lost its partner, goes on trying and raises a `SOURCE_CONNECTOR` alert with the reason: once for an outage, again each hour while it lasts, and for the next outage after it has worked for a minute. That is for the sources that poll (File, SFTP, Email, Database, JavaScript, and a DICOM listener's look for associations that still need their message and for images it has to delete or move) and those that keep a connection (Kafka, AMQP). A folder in which no file can be looked at counts as one that cannot be polled, and so does a listing that has not gone on for a minute. A failure to read a file, an email or a row is in the server log only, also when none of them can be read. What a JavaScript source loses or leaves out [raises alerts of its own](#javascript-what-it-does). Nothing tells a TCP/MLLP, HTTP or DICOM listener that its partner is gone: use an alert with the trigger "A started channel receives no messages" for it.

A source that polls, and Kafka and AMQP, start also while their partner is down or refuses the login: the channel shows STARTED, the alert goes out at once, and the source receives once it gets through. While attempts fail, the wait between them grows: from the polling interval (5 seconds for Kafka and AMQP) it doubles up to a minute, or stays the interval when that is longer. A source that listens (TCP/MLLP, HTTP, DICOM) still fails to start when its port is taken. A JavaScript source runs its script at every interval, whether or not the last run failed.

### Every destination

| Property | Required | Notes |
|---|---|---|
| `template` | No | What to send instead of the encoded message; `${...}` values are filled per message. The Mirth importer sets it from a sender's template; the editor has no field for it. |

With queue mode On Failure a message is sent at once, and goes on the destination's queue when that fails. While one waits there, or is being sent from there, later ones wait behind it, so the partner gets them in the order they came in, one at a time; once the queue is empty they are sent at once again (D-469). A message that keeps failing therefore holds back all that follow it: with a retry count of 0, which is the default, until it is delivered, so set a count for a partner that can refuse a single message for good, as an HTTP server can. (A TCP_MLLP destination does not queue [a refusal](#refusals-and-other-acknowledgements).) With **Skip Past a Failed Message** nothing waits behind it, and the order is not kept. A message that has waited is delivered as with queue mode Always: its response transformer runs then, a sender that is answered with this destination's response gets none, and a destination that waits for this one goes on without its response. Messages that a channel processes at the same time, as from two connections, have no order between them until one waits. A message that you resend, or that a restart sends again, may pass those that wait.

When the server stops while a destination is sending, the next start sends the message to it again, so the partner can get it twice. A send that then fails goes to the destination's queue if it has one, as any failed send does, unless the error is one that no queue sends again, such as an HL7 refusal. The message's variables (what scripts put in the connector, channel and response maps) are kept for sending only when the destination's queue is on. (A response transformer that names one of the maps has them kept for itself, whatever the queue mode.) A destination whose queue is off is not sent the message again when its settings use variables, because it would get other data; it ends in ERROR with the reason, and an alert. That is a `${name}` in a URL, parameter, header, topic, key, routing key, email field or target channel, a `${name}` in a database query that the message's own JSON does not hold, or a JavaScript script that names one of the message's maps (`channelMap`, `connectorMap`, `responseMap` or their shortcuts `$c`, `$co`, `$r`), `$`, `connectorMessage` or `globalThis`, itself or in a code template linked to the channel. A `${name}` in `template` does not count: the filled text is stored. To have such a message sent again, turn the destination's queue on. Resending one message to one destination is refused for the same reason when no variables are stored for it.

A message that holds half of a character is not sent: a script leaves one when it cuts text in the middle of an emoji (`msg.substring(0, 40)`), and UTF-8 has no way to write it. The destination ends in ERROR, which names the half (`U+D83D`), and no queue retries the message, because a retry sends the same text. The same goes for a half in a variable that a connector setting or a query uses. Cut with `Array.from(text).slice(0, 40).join('')`, which counts whole characters, and reprocess the message once the script is corrected (D-419). Do not reprocess a message that came with the half in it, from the script of a JavaScript source or from `routeMessage`: the database stores U+FFFD in its place in the raw content, so reprocessing sends that. Have the source or the other channel send it again instead. A channel that answers on receipt runs every message from what is stored, so it does not take one that came with a half: the sender gets an error, and an alert is raised.

A message the server stopped on before it was routed to its destinations is run again as the same message, from its stored raw content, unless it had failed already: one with an error stored ends in ERROR, with an alert, and only a person runs it again, because its sender may have been told and have sent it again (D-695). The source's scripts run again, and what they do outside the message (a database write, a message routed to another channel) happens again too. Those scripts see the source map as it was stored. A message whose raw content is not stored (Metadata and Disabled storage) ends in ERROR, with an alert and an error in the log; no destination was sent to, but its scripts may have run. One whose raw content cannot be read stays RECEIVED, with an error in the log at each deploy.

A reprocess runs the stored raw content as a new message. Its source map is that of the original, so a filter or a script that reads a file name, a header or a DICOM tag there decides as it did the first time, with `reprocessedFrom` (the id of the original) added and `channelHops` left out (D-567). Every storage mode that keeps the raw content (Development, Production and Raw) keeps the source map with it, encrypted when the channel encrypts. A date in it is text once it was stored. A message whose stored source map cannot be read is not reprocessed, and the answer says why.

A send may take as long as the timeout set on its destination, however long that is, whether the message has just come in, waits on the queue or is sent again after a server stop. A destination with a queue sends nothing else meanwhile. A send to a destination without a timeout setting is told to end after 5 minutes; one that cannot cancel what it is doing ends by its own limits (D-492). A stop ends the source first, which waits for the messages in hand while the queues go on sending, and then waits for the queued send in flight. From its beginning, as from that of a halt, the channel takes no message from its source, the API, Reprocess, another channel or an alert, although it shows started until it has ended; a send of crash recovery it waits 10 seconds for. A halt ends a queued send and puts the message back on the queue without counting an attempt; the partner may have taken it all the same. An SFTP append whose file is open already does not go back: it ends in ERROR, as [any append that is cut off](#file-security). A server that stops takes nothing more from any queue, gives queued sends 20 seconds from the signal and then does what a halt does. It has 30 seconds in all, so its container needs a longer grace period than that.

A destination that shows RECEIVED cannot be resent while its message is open: the pipeline or crash recovery is sending it, or is about to. One that shows PENDING cannot be resent either, because its queue is sending it or is about to. If that does not end, redeploy the channel.

A message that a server stop interrupts 3 times is not run again by itself, since it may be what stops the server (D-495). What had not been sent of it ends in ERROR, with the reason and an alert, and the channel goes on with the others. A run counts when the process dies in it: not a message that only waited, and not a stop with SIGTERM or SIGINT, however long the message took. A send from a queue has a count of its own for each message when it runs scripts, which a Resend starts again: those of a JavaScript destination, of a Channel Writer (the target's scripts) and of any destination with a response transformer. Other queued sends are not counted.

A message can be deleted in the message browser once it is processed and no destination of it shows PENDING. One that is still being processed or sent is refused: what is stored for it afterwards would stay when the message is gone. In a bulk delete the others are deleted, and those that were not are named. A message that waits on a queue (QUEUED) can be deleted and is then not sent; the event that records the deletion names it. A queue shows a message as PENDING while an attempt to send it lasts: to delete one whose attempts take long, stop the channel first. A message that never finishes usually ends at the channel's next start. One that does not, such as a message whose raw content cannot be read, can be deleted while the channel is stopped or undeployed, whatever its status, once what was under way when it was halted has ended.

A message is not sent again either, and ends in ERROR, when the destination it was prepared for is gone or switched off since the channel was deployed again.

A destination has a number: `#1` in the channel editor, `metaDataId` in the API and in an export. It keeps the number when you rename it, move it, change it or switch it off, and after you remove it no other destination of the channel gets that number. Queues, Resend, crash recovery and the statistics go by it, so a message reaches the destination it was prepared for or none. If you change where a destination sends, what waits on its queue goes there too. `destinationSet` in a script takes the number or the name.

Messages that wait on the queue of a destination stay there, unsent, while that destination is switched off or has its queue off, and after you remove it. The data pruner does not delete them. Each deploy that is started, and each restart, says how many wait: an error in the server log, an alert and a `QUEUE_HELD` event. To send them, switch the destination or its queue on again and redeploy. Those of a removed destination cannot be given to another. Reprocess each, which sends it to every destination the channel has now, and then delete it, or only delete it: it stays on the queue, and is reported, until it is deleted. Resend is refused for a destination that is switched off or has its queue off.

A message stored before the server kept the numbers also needs the name its destination had then ([upgrade](../ops/upgrade.md#destinations-keep-their-numbers-395)).

#### Variables that decide where a message goes

A send is refused when the message has no value for a `${name}` in an HTTP or FHIR URL, a query parameter, an email's From, To, Cc or Bcc, a Kafka topic, an AMQP routing key or a target channel. A variable set to null has no value; one set to an empty text has. Nothing is sent, the destination ends in an ERROR that names the variable, and no queue retries it. In a header, a key, a subject or a body, a name the message lacks stays as it is written.

In a URL, a value stays in the part you put it in:

- After the start of the URL, in the path or the query, it is percent-encoded, so `/`, `?`, `#` and `&` in it are text. Don't encode it in your script too, and give each path part or parameter a `${name}` of its own. A path part that is `.` or `..` is refused.
- In the host it goes in as it is, and is refused when it is empty or holds `/`, `?`, `#`, `@`, `\` or a space.
- A `${name}` that starts the URL goes in as it is, so a script can give the whole URL or its start, encoded as it should be sent. Its value can hold no `#` when more of the URL follows, and no `?` when a `/` follows.

A send is also refused, for good, when the URL is not valid once the values are in it. A `${name}` that names a configuration map entry is filled at deploy, before any of this, and goes in as it is.

#### The status and headers of an answer

When an HTTP or FHIR destination delivered, its entry in `responseMap` has `statusCode` (a number) and `headers` beside `status` and `content`. The response transformer reads them, also after a send from the queue or a restart. The postprocessor and every destination that waits for this one read them too when the message was sent at once; for one that the queue sends later they have run without the entry:

```javascript
const { statusCode, headers } = $r('Orders');
if (statusCode === 409) return 'already there';
$c('orderUrl', headers['location']);
```

The names of the headers are in lower case. A header that came more than once is a list, in the order it came. `set-cookie` holds `[redacted]`, because it is a session at the partner. They are not kept for this destination, so put what you want to see later in `channelMap`. A later destination for which the maps are kept, because it has a queue for example, has them with the response map, and the message browser shows them there. For a message that was refused there is no entry, and its error names the status.

#### Answers that could not be read as they were sent

A TCP_MLLP, HTTP or FHIR destination reads its partner's answer as text, but for one that `responseBinaryContentTypes` of an HTTP destination keeps [as base64](#binary-bodies). An answer with bytes that could not be read still decides whether the message is SENT, as any other does, because a partner that took the message must not get it again. It is stored as far as it could be read, with U+FFFD for the rest, and marked, so that nobody takes it for what the partner wrote (D-514):

- The message browser shows the reason under Response Error. A storage mode that keeps no responses keeps it too.
- The destination's entry in the `responseMap` has the reason as `charsetError`, for a response transformer, the postprocessor and the scripts of a later destination that waits for this one.
- When the channel answers with that response, a CHANNEL destination with `waitForResponse` marks its own response the same way, and the result of a script's `routeMessage` has `charsetError`. A response that the postprocessor gives has no mark.
- A warning in the log names the message, and none of the answer.

Only the partner still has the bytes. A TCP_MLLP destination reads the answer in its `charset`, which is also what it sends in. So change that only for a partner that uses the other charset both ways, or it reads your messages wrong; otherwise have it answer in the charset it is sent. An HTTP or FHIR server has to declare the charset and compression it uses. When a later answer to the same message, after a Resend, could be read, the mark goes.

## TCP_MLLP

### TCP_MLLP: what it does

The source listens on a TCP port and reads framed messages, by default MLLP (0x0B before the message, 0x1C 0x0D after it). The destination opens pooled connections to a partner and sends each message in the same framing.

The source answers every message, unless the channel's response mode is "None": then it writes nothing to the sender, not even when it could not take the message, which only the log says. A sender that waits for an acknowledgement times out and may send the message again (D-493). With `responseMode` AUTO_ACK it builds an HL7 ACK from the inbound MSH: AA when the pipeline accepted the message (a filtered message counts as accepted), AE when it failed. It never sends AR. With PASSTHROUGH it returns the response the pipeline produced, and falls back to the same ACK when there is none, or when its charset cannot hold it or it holds the end bytes of a frame before its end (both logged as an error). A message with bytes that are not valid in `charset` is stored and answered like any other, with U+FFFD in place of those bytes, `charsetError` in the source map and a warning in the log: a refusal would hold every message behind it. Only the sender still has the bytes, so set `charset` to what it sends and have it send the message again. A message recorded with an ERROR status is answered AE in either mode, unless under PASSTHROUGH the response is a partner's own refusal (an HL7 acknowledgement whose MSA-1 is neither AA nor CA), which is passed through with its code and text. Any other response may be the AA of a destination that worked while another failed.

A sender may close its side of the connection after its last message and go on reading, as `nc -N` does. Every complete message it sent before that is still processed and answered in order, and then the source closes the connection, at once when nothing waits for an answer. Until then the connection counts towards `maxConnections`.

A stop or a pause takes no new messages. The message in hand on each connection is answered first, however long it takes. Its sender has up to 15 seconds to take the answer and 2 seconds then to close; one that still sends after that is cut off, and may lose an answer it has not read. One that comes after the stop, or waits behind another on its connection, is not recorded and gets no acknowledgement before the connection closes, so its sender keeps it (with the response mode "None" it cannot tell). A halt closes every connection at once.

The destination waits for the partner's acknowledgement and reads MSA-1. AA or CA is SENT. Anything else is an ERROR, and what was wrong decides whether the destination's queue sends the message again: see [Refusals and other acknowledgements](#refusals-and-other-acknowledgements).

A message that holds the end bytes of the frame (0x1C 0x0D, or those of `frameEnd`) before its end is not sent, because the partner would take only the part before them. It is an ERROR that no queue tries again (D-690). End bytes only at its end, as in a file written from MLLP, are sent, unless `frameStart` is empty or `charset` is `utf16le`. Take the others out in the channel's preprocessor, so that a script also reads the text after them: the 0x0D among them ends an HL7 segment. This puts a space in their place inside a text, and takes only the 0x1C where a segment or the end follows. It leaves them where another frame follows: such a text is several messages, perhaps of several patients, and has to be split before it comes to the channel:

```js
return rawData
  .replace(/\x1c(?=\r(\n?[A-Z][A-Z0-9]{2}\||\s*$))/g, '')
  .replace(/\x1c\r(?!\s*(\x0b|$))/g, ' ');
```

#### Refusals and other acknowledgements

| The answer | The message | With a queue (On Failure or Always) |
|---|---|---|
| AE, AR, CE or CR | ERROR, with the code and the text of MSA-3 | Not sent again, and the next message goes out |
| An acknowledgement whose MSA-2 names another message | ERROR, which says that it is not known whether the partner has the message | The same |
| None before `responseTimeout`, or the connection closes first | ERROR | Sent again |
| One that cannot be read: no HL7 acknowledgement, no MSA-1, or a code that HL7 does not have | ERROR | Sent again |

A refused message would most often be refused again, and everything behind it would wait meanwhile, so it ends there: an alert can tell someone, who corrects the cause and reprocesses or resends the message (D-706). This holds with every queue mode, for a send from the queue, and for one that a restart sends again.

**Some partners answer AR, CR or AE for "busy, try again later".** For such a partner turn on **Retry Refusals** (`retryRefusals`) and give the destination a queue. The queue then sends again after every refusal, and after an acknowledgement for another message too, which can give the partner that message twice. With a retry count of 0, one message that is refused for good then holds back all that follow it, so set a count.

Look at the partner before you resend a message whose acknowledgement named another one: it may have it. The connection is closed after such an answer, so that the next message does not read one that was still on its way. It is also closed after an answer that cannot be read, and when none came in time, so a partner that always answers something other than an HL7 acknowledgement gets a new connection for each message.

A partner may answer a message twice, with CA when it has it and AA or AE when it has worked on it. The first answer counts, so a CA that is followed by an AE reads SENT: have the partner send one answer, the one you want to go by. The second one is left out, with a warning in the log that gives its code and control ID, whether or not another message waits on that connection by then. One that does goes on waiting for its own answer, and if that does not come, its error says that the other one was left out. This is for one further answer to a message that was answered CA on the same connection, while that is open (the last 100 such messages are remembered). Any other answer that names an earlier message counts as one for another message, when a message waits; when none waits, it is logged. A message without an MSH-10 takes whatever answer comes next, a second one too.

What reads as an accept, so that a partner that took the message is not sent it again:

- The acknowledgement is read as an HL7 message when it has an MSH, and otherwise from the first segment named exactly `MSA` (`MSAX` or `MSA1` is not one).
- MSA-1 is its first value, read up to a `^`, `~` or `&`, as HL7 tells a receiver to ignore components it does not expect: `AA^1` is AA. Case does not matter: `aa` is AA. Leading or trailing spaces do: ` AA` is an ERROR.
- An empty MSA-2 is accepted, since some partners leave it out. When the message sent has no MSH-10 (it is not HL7, or its MSH-10 is empty), there is nothing to compare, and any MSA-2 is accepted. MSA-2, when given, must equal the whole sent MSH-10 or its first component.
- Bytes that are not valid in `charset` change nothing about this. The acknowledgement is stored with U+FFFD in their place, and [marked](#answers-that-could-not-be-read-as-they-were-sent).

### TCP_MLLP security

TLS is turned on by the presence of a `tls` object holding PEM text. The channel editor has no TLS control for this connector, and the server does not resolve certificate IDs for it, so the PEM goes into the properties through the API or a channel import.

On the source, any `tls` object turns TLS on, and it must hold both `tls.cert` and `tls.key`. A `tls` object missing either one, or an empty one, fails the deploy with an error that starts `TLS configuration is incomplete:`. A `tls` value that is not an object fails with `TLS configuration is invalid:`. The listener never falls back to plaintext. To run without TLS, remove `tls` or set it to `false`. A sender has 30 seconds to finish its TLS handshake, and then its connection is closed, as one whose handshake fails is at once; both are a warning in the log with the sender's address, and there is no setting for the time. A sender that leaves before the handshake is finished is not logged, which includes one that does not trust the source's certificate and just disconnects. After deploying a TLS listener, [Check TLS is on](../ops/tls-and-phi.md#check-tls-is-on) shows how to confirm it from another machine.

On the destination, any `tls` object turns TLS on, even an empty one, and the partner's certificate is verified against `tls.ca` or the Node trust store unless `tls.rejectUnauthorized` is false. When it is verified, it has to be for the `host` as you give it, a name or an IP address. A host name is sent in the handshake (SNI), so that a partner with several certificates can answer with the right one. An address is not, nor a name with an underscore or another character that host names cannot have. A client `tls.cert` without its `tls.key`, or the reverse, fails the deploy.

### TCP_MLLP as a source

| Property | Required | Notes |
|---|---|---|
| `port` | Yes | Port to listen on, 1 to 65535. |
| `host` | No | Interface to bind. Defaults to `0.0.0.0`, every interface. |
| `maxConnections` | No | Most open connections at once. |
| `responseMode` | No | `AUTO_ACK` (default) or `PASSTHROUGH`. See what it does. |
| `charset` | No | `utf-8` (default), `latin1` (ISO-8859-1), `ascii` or `utf16le`, used to read and write frames. Case is ignored, and `utf8`, `ISO-8859-1`, `US-ASCII` and `UTF-16LE` are read as those. |
| `maxFrameBytes` | No | Most bytes one message may have, start and end bytes not counted. A longer one closes the connection without an acknowledgement, for it or for a message that ended in the same read. |
| `frameStart` | No | Start bytes in hex, such as `02` for STX. API or Mirth import only. Invalid hex refuses to deploy. |
| `frameEnd` | No | End bytes in hex, such as `03` for ETX. API or Mirth import only. |
| `tls.cert` | No | Server certificate chain, PEM. API only. Required whenever `tls` is set; without it the deploy fails. |
| `tls.key` | No | Server private key, PEM. API only. Required whenever `tls` is set; without it the deploy fails. |
| `tls.ca` | No | CA bundle, PEM, used to verify client certificates. |
| `tls.requireClientCert` | No | `true` requires and verifies a client certificate (mutual TLS). |

### TCP_MLLP as a destination

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | Partner host name or address. |
| `port` | Yes | Partner port. |
| `maxConnections` | No | Size of the connection pool. |
| `responseTimeout` | No | Milliseconds to wait for the acknowledgement before the send is an ERROR, from 1 to 2147483647; `30000` by default. |
| `acquireTimeoutMs` | No | Milliseconds a message waits for a connection, a free pooled one or a new one, from 1 to 2147483647; `30000` by default. It comes before `responseTimeout`, so a send can take both. While the partner refuses connections, each connection in the pool is tried again after a second (or a quarter of this, if that is shorter), and the outage is logged once. A stop waits for the messages that wait; a halt ends their sends at once. |
| `charset` | No | As for the source: `utf-8` (default), `latin1`, `ascii` or `utf16le`, used to write the message and read the acknowledgement. A message with a character the charset does not have is an ERROR that names the character, and nothing is sent. A queued destination retries it like any failed send, with the message as it is stored: a new charset helps it, a changed transformer does not. |
| `retryRefusals` | No | Whether a queue sends a message again that the partner refused (AE, AR, CE or CR) or answered with another control ID; `false` by default. For a partner that refuses when it is busy. See [Refusals and other acknowledgements](#refusals-and-other-acknowledgements). |
| `frameStart` | No | Start bytes in hex. API or Mirth import only. |
| `frameEnd` | No | End bytes in hex. API or Mirth import only. |
| `tls.cert` | No | Client certificate, PEM, for mutual TLS. Any `tls` object turns TLS on. Needs `tls.key`. |
| `tls.key` | No | Client private key, PEM. Needs `tls.cert`. |
| `tls.ca` | No | CA bundle, PEM, used to verify the partner. The Node trust store when empty. |
| `tls.rejectUnauthorized` | No | Verification is on unless this is `false`. Set it false only for an audited exception. |

### TCP_MLLP limits

- No TLS control in the channel editor, and no certificate store support: TLS needs raw PEM in the properties.
- The source sends AA or AE only. There is no setting to send AR or a custom acknowledgement apart from PASSTHROUGH.

## HTTP

### HTTP: what it does

The source runs an HTTP or HTTPS server on its own port and accepts requests on one path, or with `matchSubpaths` on every path below it too, and with the methods in `method`. Another method gets 405, with the ones it takes in `Allow`, another path 404, failed authentication 401, a body over `maxBodyBytes` 413, and a request to a channel that has just been undeployed 503. An accepted request answers `responseStatusCode` (a filtered message counts as accepted); a pipeline failure, or any other error in handling it, answers `errorStatusCode`. With the channel's response mode "None" the answer is that status without a body. A script can choose [the status and the headers](#a-status-and-headers-of-your-own).

A stop or a pause takes no new messages: one that comes on a connection still open gets 503, and the connection is closed. A message already in the pipeline is answered first, however long it takes, and its sender then has 15 seconds to read the answer. A body still arriving has 5 seconds, and then its sender gets 503 (413 if it is over `maxBodyBytes` by then). A halt closes every connection at once.

The source keeps a body whole or refuses it, and a refused body is never stored (D-334 in [DECISIONS.md](../progress/DECISIONS.md)):

- A body with `Content-Encoding` `gzip` (or `x-gzip`), `deflate` (the zlib format) or `br` is decompressed. Any other coding, or two codings, gets 415. A body that does not decompress, or has bytes after the compressed data, gets 400. A `Transfer-Encoding` other than `chunked` gets 501.
- A few bytes can decompress to a large body, so the source decompresses at most two at once, the rest waiting in order. When the decompressed bytes of the requests not answered yet reach four times `maxBodyBytes`, or 64 MiB if that is more, a compressed body gets 503 with `Retry-After: 1`. Uncompressed bodies are not affected, and there is no setting for either limit.
- Text is read in the charset the Content-Type declares, or in `bodyCharset` when it declares none. A body that is not valid in that charset, and a declared charset the server cannot decode, get 415. The response names the charset, and the server logs a warning with the sender's address and Content-Type, never the body. ISO-8859-1 and Windows-1252 have a character for every byte, so a body read in them is never refused for its charset. A charset is read the same on every Node version, or gets 415 on one that does not know it (`ISO-8859-16` on early versions of Node 24). As in browsers, a body that declares ISO-8859-1 or US-ASCII is read as Windows-1252, which differs from ISO-8859-1 only in the bytes 0x80 to 0x9F; `bodyCharset` `latin1` reads those as control characters.
- A binary body (a PDF, an image, a form with a file in it while `readForms` is off) is not valid UTF-8, so it gets 415. PostgreSQL cannot store text that holds U+0000 in plain either, so a channel that stores its content without encryption answers `errorStatusCode` to such text in any charset, and the sender may send it again. To keep binary bodies, name their types in `binaryContentTypes`, or set `bodyCharset` to `base64` for every body: see [binary bodies](#binary-bodies).
- A body over `maxBodyBytes` gets its 413 at its end, or after 10 more seconds if it is still arriving, and the connection is then closed.
- A sender that closes its connection before its compressed body is handled is not dispatched: it got no answer, so it sends the message again.
- Requests pipelined on one connection behind a compressed one may be handled first.

The source map says what else the request held: `method`, `path` (as in the URL, without the query), `headers`, `queryString` and `contentType`. The names of headers are in lower case. A header or a query parameter that came once is text, and one that came more than once is a list in the order it came, so a script that takes both writes `[sourceMap.queryString.code].flat()` (D-584). The values of `Authorization`, `Proxy-Authorization`, `Cookie` and `X-API-Key` are `[redacted]`. The headers are as sent, so a `content-encoding` there does not mean the message is still compressed.

The destination sends each message as the request body, or, with `formParts`, as a [multipart form](#multipart-forms). A 2xx response is SENT, and so is a 4xx or 5xx that `acceptedStatusCodes` names, for a partner that answers 409 when it already has the message, or 404 to a query that finds nothing. A 3xx is an ERROR because redirects are not followed, and any other status is an ERROR with the status in the message. Only the status decides: an HL7 acknowledgement in the body is stored and not read, so one that refuses the message in a 2xx response is SENT unless a response transformer looks at it, and an ERROR for its status is one that a queue sends again. A [response transformer and a postprocessor](#the-status-and-headers-of-an-answer) can read the status and the headers of a response that is SENT. A response of a type in `responseBinaryContentTypes` is stored [as base64](#binary-bodies), and any other is read in the charset its Content-Type declares (ISO-8859-1 and US-ASCII as Windows-1252, as in browsers), else as UTF-8; a byte order mark wins over both and is left out. A compressed one (gzip, deflate, br or zstd, or several of them) is decompressed first. One that is not valid in its charset or declares one the server does not know changes nothing about the status: it is stored as far as it could be read, with U+FFFD for the rest, and [marked](#answers-that-could-not-be-read-as-they-were-sent). So is one that is still compressed because its coding is another one; as base64 it is kept as it came, and marked too.

Part of an answer is never stored as if it were all of it (D-474). An answer larger than `maxResponseBytes`, as it arrives or once it is decompressed, is not read further, and none of it is stored. The same goes for one that is not valid in its `Content-Encoding`: plain text sent as gzip, damaged data, data that ends too early, or data with other bytes after its end. So does one that is not valid HTTP, such as one with more data than its `Content-Length`, which is seen only when the rest comes at once. If a partner's server does that, the header `Accept-Encoding: identity` on the destination asks it not to compress. The message is then an ERROR that gives the status and the reason. After a status that counts as sent (2xx, or one of `acceptedStatusCodes`) no queue sends it again, because the partner received it: look there to see what became of it, and reprocess it if the partner did not take it. After any other status it is retried as any refused message is. An answer cut short by a dropped connection is an ERROR, whatever its status, because the part that is missing could say that the message was refused; a queue sends the message again, so the partner can get it twice (D-473). An answer that is not compressed and has neither a length nor chunks cannot be told from one cut short: it is stored as far as it came, without a warning.

Besides the headers you set, each request has `Accept: */*`, `Accept-Language: *`, `Sec-Fetch-Mode: cors`, `User-Agent: node`, an `Accept-Encoding` and its `Content-Length`. A header of your own with one of these names takes its place, except `Content-Length` and `Transfer-Encoding`, which are always the server's own. An idle connection is used again for up to 4 seconds. The server goes through the proxy in `HTTP_PROXY` and `HTTPS_PROXY` only when it runs with `NODE_USE_ENV_PROXY=1` ([deployment](../ops/deployment.md#behind-an-outbound-proxy)).

#### A status and headers of your own

A script says in a map what the caller gets, and the source's settings say where to look (D-583):

```js
// Response Status Code: ${status}, response header Location: /orders/${orderId}
channelMap.status = 201;
channelMap.orderId = '7';
// Response Headers Variable: replyHeaders
channelMap.replyHeaders = { 'Cache-Control': 'no-store', 'Set-Cookie': ['a=1', 'b=2'] };
```

- A name is looked up in the response map, the channel map and the source's connector map, then in the global maps and the configuration map, as they are after the message's last script, and then in the source map. So `${path}` works too.
- Without a value, `responseStatusCode` is 200 and a header is left out.
- A message that failed gets the status only when it is from 400 up, with the headers and the response that go with it. With any other, and with a fixed `responseStatusCode`, its caller gets `errorStatusCode`: nobody is told that a failed message was taken. A script that throws takes what it had put in the maps with it, so set the status in an earlier script, or end without throwing.
- A status that is not 200 to 599, and a header that holds a line break or another character no header may have, are never written: the caller gets `errorStatusCode`, and the log names the header, not its value. So nothing in a message can add a header or a second answer.
- `Content-Length`, `Content-Encoding`, `Transfer-Encoding`, `Connection` and the like say how the answer is written, which is the server's to decide. `responseHeaders` refuses to deploy with one, and one in the variable is left out. So a script can hand on the `headers` of a partner's answer: its cookies, which scripts read as `[redacted]`, are left out too. Its `content-type` takes the place of `responseContentType`, so delete it unless it says UTF-8, which text is answered in.
- The variable holds a plain object. Maps keep what JSON can hold, so a JavaScript `Map` arrives in them empty and sets no header, and a `Date` as an ISO text, which `Last-Modified` does not take.

| Response mode | What the caller gets |
|---|---|
| On receipt | The status and the headers that are fixed. No script has run yet, so a `${name}` or a `responseHeadersVariable` refuses to deploy. |
| After source transformer | What the scripts set, the postprocessor and the scripts of a destination that was sent to at once included. The body is the first response of a destination. A destination that failed does not count: only a failure up to the source transformer gives a caller `errorStatusCode`. |
| After destinations | The same, but a destination that failed counts. |
| Postprocessor, Destination | The same, with the response of the postprocessor or the destination as the body. |
| None | The same, without a body. |

A batch (`processBatch`) is answered once: for its first message that failed, or else its last.

#### Binary bodies

A message is text, so a PDF or an image travels through a channel as base64, and each side has a setting for it (D-585). All are off by default.

| Body | Setting | Does |
|---|---|---|
| A request to the source | `binaryContentTypes` | A body whose content type fits is the message as base64. Any other is read as text. |
| The source's answer | `responseBinary` | The response is decoded from base64, and the caller gets the bytes. |
| A request of the destination | `binary` | The content is decoded from base64, and the partner gets the bytes. |
| The answer to the destination | `responseBinaryContentTypes` | An answer whose content type fits is stored as base64. Any other is read as text. |

- The two for content types are regular expressions for the whole type, in any case and without its parameters: `application/pdf|image/.*`, or `application/.*(?<!json|xml)|image/.*|video/.*|audio/.*`, which is Mirth's default. That one also has `application/x-www-form-urlencoded` and `application/hl7-v2`, whose bodies are text. Avoid a repetition inside a repetition, such as `([a-z]+)*`: the sender chooses the type, and one that almost fits can then hold up the server for seconds. A body without a Content-Type is `text/plain`.
- A type that fits is base64 whatever charset it declares and whatever `bodyCharset` says. Compressed bodies are decompressed first.
- A script tells the two apart by `sourceMap.contentType`, or `headers['content-type']` of an answer, and reads the bytes with `Base64` of the [script helpers](script-helpers.md).
- To hand a file on unchanged, put no script between that edits it, and set `contentType` or `responseContentType` to its type.
- Content that is not base64 is not sent. For the destination the message is an ERROR that no queue retries. For the source the caller gets `errorStatusCode`, and the log says why. So with `responseBinary` every response of the channel must be base64, one that explains an error too. By then the message has been processed, and a caller that gets the error may send it again.
- `maxBodyBytes` and `maxResponseBytes` count the bytes, not the base64, which is a third longer.
- With `processBatch`, a body kept as base64 is an error to its sender: a batch is split as text.

#### Multipart forms

With `readForms` on, the source makes one JSON message of a `multipart/form-data` body, which is what a web page or `curl -F` sends files as (D-649):

```json
{ "parts": [
  { "name": "mrn", "content": "12345" },
  { "name": "report", "filename": "a.pdf", "contentType": "application/pdf", "base64": true, "content": "JVBERi0x" }
] }
```

- The parts are in the order they came, and a name can come more than once. A part without a `filename` or a `contentType` has no such key. A file name that the sender wrote for a character set (`filename*`) is read, and comes before a plain one. Nothing else is decoded in it: a browser writes a quote as `%22`.
- A part that came with `Content-Transfer-Encoding: base64`, as mail libraries send files, is decoded first. One in another encoding, such as `quoted-printable`, gets 415.
- **A part with `base64` holds its bytes in base64**, any other is text. It goes by the part's type: `binaryContentTypes` where you set it, for a part without a type as for `text/plain`. Where you did not, a part is text when it has no type, or `text/*`, a JSON, XML or HL7 v2 type or `application/x-www-form-urlencoded`. A file of a type its sender does not know comes as `application/octet-stream`, so as base64.
- Text is read in the charset the part declares, or in `bodyCharset`, and one that is not valid in it gets 415. With `bodyCharset` `base64` every part is base64.
- To send the file on, return the `content` of its part from a transformer, and turn on `binary` on the destination, or `base64` on a part of a form.
- A form that is empty or cut short gets 400, and so does one with a part that has no header, or no empty line after it. The boundary must be named and have at most 70 characters, as the standard has it. One with more than 1,000 parts, or more than 1 MiB of part headers, gets 413, as one over `maxBodyBytes` does. The answer and the log name a part by its number and hold nothing of it.
- Any other body is read as without the setting. `sourceMap.contentType` tells them apart. A form is taken apart even when `binaryContentTypes` has `multipart/form-data` in it.
- With `processBatch`, a form is an error to its sender: a batch is HL7 text.
- A file name comes from the sender. Do not use it as a path without checking it.

The destination sends a form when `formParts` has any part (D-650):

| Name | Content | File name | Content type | `base64` |
|---|---|---|---|---|
| `mrn` | `${mrn}` | | | |
| `report` | `${msg}` | `report-${messageId}.pdf` | `application/pdf` | on |

- Each text may use `${msg}` for the content, `${messageId}`, `${channelId}`, `${metaDataId}` and message variables. A name the message has no value for is sent as written.
- With `base64` the partner gets the bytes that the content stands for. Content that is not base64 makes the message an ERROR that no queue retries, and nothing is sent.
- Text is sent as UTF-8. `contentType` is written as you set it, so a charset in it must be UTF-8. With none, a `base64` part says `application/octet-stream`, and a partner takes any other for plain text.
- A quote or a line end in a name or a file name is written `%22`, `%0D` or `%0A`, as browsers do, and a backslash at its end `%5C`. A part whose name the message leaves empty, or a content type with a line end, or a character that is not ASCII, makes the message an ERROR that no queue retries. So nothing in a message can add a header or a part.
- The destination names the boundary in the Content-Type itself. So `contentType` of the destination is not used, and a `Content-Type` in `headers`, `binary` or the method `GET` refuses to deploy with a form.

### HTTP security

Set `scheme` to `HTTPS` and pick certificates from the certificate store. At deploy the server replaces the certificate IDs with PEM.

The source refuses to deploy when `scheme` is HTTPS and there is no `tls.serverCertId`, when that certificate has no private key, or when a referenced certificate does not exist. It cannot run plaintext by accident.

The destination verifies the server certificate against `tls.caCertId` or the Node trust store. With `scheme` HTTPS, a client certificate without a private key refuses to deploy. With no `scheme` and an `https://` URL, the request uses the Node trust store; to trust a private CA that way, set `NODE_EXTRA_CA_CERTS` for the server.

### HTTP as a source

| Property | Required | Notes |
|---|---|---|
| `port` | Yes | Port to listen on. |
| `host` | No | Interface to bind. Defaults to `0.0.0.0`. |
| `path` | No | Path to accept, `/` by default. Must start with `/`. |
| `matchSubpaths` | No | `true` also accepts any path below `path` (`/api` takes `/api/report`, not `/apix`). Scripts find the path of a request in `sourceMap.path`. |
| `method` | No | The method accepted, or a list of them: `GET`, `POST` (default), `PUT`, `PATCH`, `DELETE`, `HEAD` or `OPTIONS`, in any case. Scripts find the one of a request in `sourceMap.method`. |
| `responseContentType` | No | Content-Type of the reply. |
| `responseStatusCode` | No | Status for an accepted message, 100 to 599; `200` by default. Or a text with `${name}`, for [one that a script sets](#a-status-and-headers-of-your-own). |
| `responseHeaders` | No | More headers of the reply. Values may use `${name}`. A `Content-Type` here takes the place of `responseContentType`. |
| `responseHeadersVariable` | No | The map variable in which a script puts headers, by name. They take the place of those in `responseHeaders`. |
| `responseBinary` | No | `true` decodes the response from base64 and answers with the bytes: see [binary bodies](#binary-bodies). |
| `errorStatusCode` | No | Status when the pipeline fails and no script set one, or the request cannot be handled, 100 to 599; `500` by default. |
| `maxBodyBytes` | No | Largest request body, both as received and once decompressed; a larger one gets 413. |
| `bodyCharset` | No | How a body is read when its Content-Type declares no charset: `utf-8` (default), `latin1` (ISO-8859-1) or `windows-1252`. A declared charset wins over these. `base64` keeps the bytes of every body, text included, whatever its Content-Type says. The `charset` key older editors saved is still ignored. |
| `binaryContentTypes` | No | A regular expression for the content types whose body is kept as base64: see [binary bodies](#binary-bodies). None by default. |
| `readForms` | No | `true` makes one JSON message of the parts of a `multipart/form-data` body: see [multipart forms](#multipart-forms). Off by default. |
| `auth.type` | No | `BASIC`, `DIGEST` or `TOKEN`. With no `auth` object, anyone who can reach the port can post. |
| `auth.username` | No | Expected username. Required with `BASIC` and `DIGEST`: a guard without it refuses to deploy. |
| `auth.password` | No | Expected password. Required with `BASIC` and `DIGEST`: a guard without it refuses to deploy. |
| `auth.realm` | No | With `DIGEST`, what a caller is told it signs in to: printable ASCII without a quote or a backslash. Default `GalvaniGraph`. A client may keep its password by this name. |
| `auth.algorithm` | No | With `DIGEST`, `MD5` (default) or `SHA-256`. Many clients know only MD5. |
| `auth.token` | No | Expected bearer token, compared with `Authorization: Bearer <token>`. Required with `TOKEN`: a guard without it refuses to deploy. |
| `scheme` | No | `HTTP` or `HTTPS`. HTTPS needs `tls.serverCertId`. |
| `tls.serverCertId` | No | Certificate store entry with a private key. Required when `scheme` is HTTPS. |
| `tls.caCertId` | No | CA used to verify client certificates. |
| `tls.requireClientCert` | No | `true` requires a client certificate (mutual TLS). |

#### Digest sign-in

With Digest (RFC 7616) the password itself is never sent, only a hash of it with a number from the server. It does not hide or protect the message, and somebody who records a request can try passwords on it: use HTTPS and a long random password with it as with Basic.

- **As a source**, it answers a request without a right signature with 401 and a new number (nonce). It takes each signed request once; a nonce serves for 5 minutes and 1,024 requests, after which the client is told to sign again. What is signed includes the path and the query as they arrive, so a proxy in between must not change them.
- **As a destination**, it sends the first message unsigned, is refused, and sends it again signed with what the server asked for. Messages after it are signed at once. A server that acts on a message before it refuses it would get it twice; use Basic there. It answers SHA-512/256, SHA-256 and MD5, whichever is the strongest that the server offers.

#### OAuth2 sign-in

A destination with `auth.type` `OAUTH2` gets a token from an OAuth2 server with the client credentials grant, and sends each message with it. It keeps the token, asks for another before it ends, and when the partner refuses one that it kept (401), it sends that message once more with a new one.

- When the OAuth2 server gives no token, the message is not sent. The error names the status and the OAuth2 error code, and a queue tries again. When the partner refused the message with an earlier token, it did get the message, and the error says so. `responseTimeout` is for the token and the message together.
- An OAuth2 server on another host than the partner is always verified, by the public CAs and by `tls.caCertId`, which counts for it without `scheme` HTTPS too. It does not get the client certificate. One on the same host as an HTTPS partner is reached with the `tls` settings of the partner.
- Whoever reads a token can use it until it ends, so send to an `https://` URL. An `http://` one is not refused.
- To share a client between channels, put the secret in the configuration map and set `auth.clientSecret` to `${name}`.
- A signed assertion in place of the secret (SMART backend services) and other parameters in the token request are not there. The [FHIR](#fhir) destination has no OAuth2; an HTTP destination can post a resource with it.

### HTTP as a destination

| Property | Required | Notes |
|---|---|---|
| `url` | Yes | Target URL. May use `${name}` [message variables](#variables-that-decide-where-a-message-goes). A user name and password in it sign in with Basic, unless there is an `Authorization` header; `auth` is the better place for them, and wins over both. |
| `method` | No | `GET`, `POST` (default), `PUT`, `PATCH` or `DELETE`, in any case. |
| `headers` | No | Name and value pairs; values may use `${name}`. Text saved by older editors is read as `Name: value` lines. |
| `parameters` | No | Query parameters added to the URL; values may use `${name}`, and a variable the message lacks is an ERROR. |
| `auth.type` | No | `BASIC`, `DIGEST` or `OAUTH2`. With no `auth` object, only what the URL and the headers hold is sent. Credentials saved as `basicAuth` are read as `BASIC`. |
| `auth.username` | No | User name. Required with `BASIC` and `DIGEST`. |
| `auth.password` | No | Password; may be blank. Required with `BASIC` and `DIGEST`. |
| `auth.endpoint` | No | With `OAUTH2`, and required then: the token URL of the OAuth2 server. It must be https, but for one on the same computer. |
| `auth.clientId` | No | With `OAUTH2`, and required then: the client ID. |
| `auth.clientSecret` | No | With `OAUTH2`, and required then: the client secret. |
| `auth.scope` | No | With `OAUTH2`, what the token is for, with spaces between several. Some servers require one. |
| `auth.clientAuth` | No | With `OAUTH2`, where the client ID and the secret go: `HEADER` (default) for a Basic header, or `BODY` for the body of the token request. |
| `contentType` | No | Content-Type of the request body. |
| `responseTimeout` | No | Milliseconds before the send is an ERROR, from 1 to 2147483647; `30000` by default. |
| `maxResponseBytes` | No | Largest answer in bytes, as received and once decompressed: from 1 to 268435456 (256 MiB), `52428800` (50 MiB) by default. A larger one is not stored, and the message is an ERROR. |
| `acceptedStatusCodes` | No | Statuses from 400 to 599 that count as sent, as a list of numbers or as text such as `404, 409`. None by default. |
| `binary` | No | `true` decodes the content from base64 and sends the bytes: see [binary bodies](#binary-bodies). |
| `formParts` | No | List of parts, each with `name` and `content` and optional `filename`, `contentType` and `base64`; its texts may use `${name}`. With any, the body is a [multipart form](#multipart-forms) of them. |
| `responseBinaryContentTypes` | No | A regular expression for the content types whose answer is stored as base64. None by default. |
| `scheme` | No | `HTTPS` uses the certificates below, and a send to a URL that is not `https://` is an ERROR. Without it the URL decides, and the certificates are not used, but for the CA with [OAuth2](#oauth2-sign-in). |
| `tls.caCertId` | No | CA used to verify the server, and an [OAuth2](#oauth2-sign-in) server beside the public CAs. The Node trust store when empty. |
| `tls.clientCertId` | No | Client certificate with a private key, for mutual TLS. |
| `tls.rejectUnauthorized` | No | Verification is on unless this is `false`. |

### HTTP limits

- Redirects are not followed; set the final URL.
- No `multipart` type but `multipart/form-data` is taken apart or sent, and a multipart answer is stored as its own text.
- A form has the parts that are set. A script cannot make their number depend on the message.

## FILE

### FILE: what it does

The source polls a local directory for files that match a glob, reads each one as a message, and then deletes, moves or leaves it. A file is read whole, and takes two to three times its size in memory while it is, up to twice its size of that in the heap of Node on versions before 24.20 (D-659). The destination writes each message to a file in a local directory.

Only paths the server process can open are reachable: the local disk and anything the operating system has mounted. There is no FTP, SMB, S3 or WebDAV. For SFTP use the [SFTP](#sftp) connector.

The source leaves alone the files a Mirth File Reader leaves alone. It never reads a name ending in `.ignore`, and it holds back a file while a file named after it plus `.ignore` sits next to it: `a.hl7` is not read while `a.hl7.ignore` exists, and is read on the next poll after that file is removed. With `ignoreDot` on (the default) it skips names starting with `.`, and its filter is case-sensitive. A name of the form `.galvanigraph-<uuid>.tmp` is the temporary file of a destination, or of a source's list of files it sent, and is never read.

A file is checked again when its turn comes, which can be long after the folder was listed, and after it was read: one that changed and is too new, or that changes while it is read, waits for a later poll. One that is gone once it was read is processed, with a warning in the log. It is checked once more before it is deleted or moved. One whose size or modification time changed while its message was processed is left in place and read again as it is then, so a sender that appends to a file after it was read has the whole file delivered again. A change that keeps both the size and the time is not seen, nor is one in the moment between the last check and the delete or move.

A file the channel stored with an ERROR status, or whose delete or move failed after it was sent, is left in place and not read again, with an ERROR in the log. The list of those files is `.galvanigraph-quarantine.json` in the directory, as [for SFTP](#sftp-what-it-does), and a list that cannot be read holds the source, as there. A file the channel did not take, because its message could not be stored, is left in place and read again at the next poll, with an ERROR in the log each time that names the file and says why. One that can never be stored, such as text with U+0000 on a channel that stores its content without encryption (database error 22021), logs it at every poll until you take the file out.

On Windows a file that another program has open, such as a virus scanner, often cannot be deleted or moved. The connector tries again for about 1.5 seconds, the source as well as the destination when it puts a finished file in place, and only then has the delete or move failed. The source looks at the file before each try, so one that was written again meanwhile is left in place and read. While it tries, a destination does not replace a file that was written meanwhile, by a later message for example: the send fails. With a queue, the next attempt is a new send and replaces the file, as after any other failure. An SFTP server does not say that a file is in use, so the SFTP connector tries once.

A file with bytes that are not valid in `charset` is read all the same: each of those becomes U+FFFD, the message has `charsetError` in its source map, a warning in the log names the file, and the file is then deleted or moved like any other. A reprocess of the message has the mark too. Only the file has the original bytes, so prefer `MOVE` to `DELETE`: after `DELETE` they are gone.

`MOVE` does not replace a file. When the target folder has one of the same name, the file stays where it was and is in that list: it was delivered once and is not delivered again. Rename or remove one of the two, and move the file yourself. A sender that uses the same name every day needs `DELETE`, or something that clears the target folder. On a file system without hard links (FAT, some network shares) an empty file takes the name for a moment before the file has it, and is left there if the server is killed in that moment.

### FILE security

A File source or destination may use only directories under `FILE_CONNECTOR_ROOTS`, a comma separated list of absolute paths the operator sets in the server's environment ([deployment](../ops/deployment.md)). With it unset, every File connector refuses to deploy, and Test Connection reports the same. The server's install directory (its code and `.env`), its working directory, `/proc`, `/sys` and `/dev` are refused even inside a root. The check runs after symlinks are resolved, at deploy, on every poll, before every move and before every write, so a `..` in `outputPattern` or a directory later replaced by a symlink cannot reach outside the roots. A symlink counts as the place it leads to, also when nothing is there yet: a write through one that leads outside the roots is refused, and one that leads inside them is used. A file is checked once more when it is open, before the message is written to it (D-564, which also says what a check cannot cover while somebody changes the folders on the host). Files in a source directory that are themselves symlinks are skipped. A directory inside the roots that Windows is still deleting is refused as gone (`ENOENT`), not as outside the roots. Without this check a deployer could read the server's `JWT_SECRET` through a File source or overwrite its code through a File destination (D-315 in [DECISIONS.md](../progress/DECISIONS.md)).

The connector adds no transport security. A network share must be protected where it is mounted, and the server process's file permissions decide what it can read and write inside the roots. A destination writes through a temporary file and renames it by default, so a partner never reads half a file. An append or a write without a temporary file that is cut off may leave part of the message in the file, or all of it when only the last answer did not come, and the message's error names the file. Such an append is never sent again, whatever the queue mode, because the whole message would then stand behind what is there. Look at the file first. When all of the message is there, do not reprocess it, or it is there twice. When part of it is there, take that out and reprocess the message; when nothing is there, reprocess it. An append whose file could not be opened wrote nothing and is retried as any other error, and so is a write without a temporary file, which empties the file first.

### FILE as a source

| Property | Required | Notes |
|---|---|---|
| `directory` | Yes | Directory to poll: an absolute path under `FILE_CONNECTOR_ROOTS`. |
| `fileFilter` | No | Glob (`*`, `?`) for the files to read, `*` by default. Not empty. Case-sensitive on every platform, Windows included, as a Mirth File Reader's filter is: `*.hl7` does not match `A.HL7` (D-304 in [DECISIONS.md](../progress/DECISIONS.md)). |
| `ignoreDot` | No | On by default: names starting with `.` (editor swap files, partner lock files) are never read or deleted, as in Mirth. `false` reads them. |
| `pollingIntervalMs` | No | Milliseconds between polls, a whole number from 100 to 2147483647 (about 24.8 days), 5000 by default. |
| `sortBy` | No | `NAME` (default), `DATE` or `SIZE`: the order files are read in. |
| `charset` | No | `utf-8` (default), `latin1` (ISO-8859-1), `ascii` or `utf16le`, used to decode the file. Case is ignored, and `utf8`, `ISO-8859-1`, `US-ASCII` and `UTF-16LE` are read as those. Any other refuses to deploy, in binary mode too. Bytes that are not valid in it become U+FFFD, see above. |
| `binary` | No | `true` reads the file as base64 instead of text. |
| `checkFileAge` | No | On by default: skip files younger than `fileAgeMs`, so a file still being written is not read. Checked when the folder is listed, and again for a file that changed before its turn. |
| `fileAgeMs` | No | Minimum file age in milliseconds, a whole number from 0, 1000 by default. |
| `postAction` | No | `DELETE` (default), `MOVE` or `NONE`. The default deletes each file after the pipeline accepts it. `NONE` leaves the file in place, so the next poll reads it again. |
| `moveToDirectory` | No | Where `MOVE` puts processed files: an absolute path under `FILE_CONNECTOR_ROOTS`. Required when `postAction` is `MOVE`. A file already there is not replaced. |

### FILE as a destination

| Property | Required | Notes |
|---|---|---|
| `directory` | Yes | Directory to write to, an absolute path under `FILE_CONNECTOR_ROOTS`; created if missing. |
| `outputPattern` | No | File name, `${messageId}.txt` by default. Only `${messageId}` and `${timestamp}` are filled; any other placeholder refuses to deploy. Without `${messageId}` and with append off, each message overwrites the last file of that name (a warning is logged). A name that resolves outside `FILE_CONNECTOR_ROOTS` is not written and the message errors. |
| `charset` | No | As for the source: `utf-8` (default), `latin1`, `ascii` or `utf16le`, used to encode the file. A message with a character the charset does not have is an ERROR that names the character, and nothing is written. |
| `binary` | No | `true` decodes the content from base64 and writes the bytes. Line breaks, indented lines, missing padding and the URL-safe alphabet (`-` and `_`) are accepted. Content that is not base64 is an ERROR that names the first character that does not belong, or says that the length does not fit, and nothing is written; a queued destination retries it like any other error (D-419). A text of letters and digits without spaces can be valid base64 by chance and is decoded. |
| `tempFileEnabled` | No | On by default: write a temporary file (`.galvanigraph-<uuid>.tmp` in the same folder), then rename it. Not used for an append. |
| `appendMode` | No | `true` appends to the file instead of replacing it. An append that is cut off [is not sent again](#file-security). |

### FILE limits

- Local paths and OS mounts only. FTP, SMB, S3 and WebDAV are not supported; the Mirth importer warns that such a channel will not deploy.
- Absolute paths under `FILE_CONNECTOR_ROOTS` only. An imported Mirth channel whose directory is outside the roots refuses to deploy until the path or the roots change.
- No `${originalFilename}` in `outputPattern`: the destination does not receive the source file name (D-219 in [DECISIONS.md](../progress/DECISIONS.md)).

## SFTP

### SFTP: what it does

The source polls a directory on an SFTP server for files that match a glob, downloads each one as a message in name order, and then deletes, moves or leaves it. The source map holds `originalFilename`, `remoteDirectory`, `fileSize` and `lastModified`, and `charsetError` when the file had bytes that are not valid in `charset`.

A file the channel stored with an ERROR status, or whose delete or move failed after it was sent, is left in place and not read again. The list of those files is kept in `.galvanigraph-quarantine.json` in the remote directory, so it survives a restart, and that file is never read as a message. A `.galvaniflow-quarantine.json` or `.mirthless-quarantine.json` left by a version from before a rename is still read, and never read as a message. The list records each file by name and modification time, so a file uploaded again with a new modification time is read. A file the channel did not take is read again at the next poll, with an ERROR in the log each time, [as for FILE](#file-what-it-does).

A source that cannot tell which files are on that list takes none: one sent twice can be a second lab result or a second order. That is so when the list is there and cannot be read, when the server does not say whether it is there, and when it is damaged. The error, and the alert if the channel has one, name the list. The source tries again at each poll, for as long as it takes. A list that cannot be read is mostly a matter of rights: the account needs to read the whole folder, names that start with a dot included. A damaged one needs a person. Restore it from a backup, or find out on the Messages page which files in the folder were sent already, move those out of the folder, and then delete the list.

The list is written under a temporary name and then put in its place in one step, so a connection that breaks does not damage it. It is written in place on a server without that step (the `posix-rename@openssh.com` extension), and in a folder whose rights do not allow a new file or a rename. In a folder that allows a new file and neither a rename nor a delete, one `.galvanigraph-<uuid>.tmp` stays behind after each deploy, with a warning in the log.

A file that changes between the listing and its turn, while it is read, or while its message is processed is handled [as for FILE](#file-what-it-does). SFTP carries modification times in whole seconds, so a change that keeps the size within the same second is not seen. `MOVE` does not replace a file, as for FILE; on a server whose rename replaces, one that appears in the target folder in the same moment can be.

A source that is stopped waits for a file it has downloaded, and deletes, moves or lists it before the connection closes. One that is still being downloaded is left for the next start. A halt does not wait, and the downloaded file is dealt with when its message ends. A server that does not answer the close is left after 2 seconds, and the connection is closed on this side; while a file is dealt with, each request has 30 seconds.

The destination uploads each message as a file, encoded as UTF-8. Each send opens its own connection, creates `remoteDirectory` if it is missing, writes the file and disconnects. A send that takes over 30 seconds is an ERROR. The response is the remote path written.

The file is written as `.galvanigraph-<uuid>.tmp` in the same folder and then renamed, so a partner never reads half a file, and a partner that reads every name in the folder can be told to leave that form alone. A source of this connector never reads it. The rename replaces an existing file in one step on OpenSSH and any server with its `posix-rename` extension. On another server whose rename refuses an existing name, that file is renamed aside to a name of the same form and deleted once the new one is in place, so for a moment there is none; if the new one cannot take its place it is renamed back. The file that replaces another is a new one, with the owner, permissions and links the server gives it. A server that allows no renames, refuses a name of that form, or takes each upload as a file the moment it closes, needs `tempFileEnabled` off. A send that fails removes its temporary file, unless that may be the only copy on the server, and the message's error names the files that are left and the one that may hold the message or, for an append or a write without a temporary file, part of it. An append that fails once the server has opened the file is never sent again, [as for FILE](#file-security).

A Mirth File Reader or File Writer with the sftp scheme imports as this connector.

### SFTP security

The connection is SSH. Host key checking is on by default: the connector accepts the server only if its key matches `hostKey`, so a channel with `strictHostKey` on and `hostKey` empty refuses to deploy.

`hostKey` is the base64 public key blob, not a `SHA256:` fingerprint. Get it with `ssh-keyscan -t ed25519 sftp.example.org` and copy the third field of the output line (the text after `ssh-ed25519`, starting `AAAA`). Do not paste the whole line or the key type. Use the key type the server presents; for an RSA-only server use `-t rsa`. Check the value against the server's own `/etc/ssh/ssh_host_ed25519_key.pub` over a trusted path, because `ssh-keyscan` itself trusts the network.

Setting `strictHostKey` to false turns the check off and lets anyone who can intercept the connection receive the files. Don't do that for PHI.

### SFTP as a source

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | SFTP server. |
| `port` | No | SSH port, 22 by default, 1 to 65535. |
| `username` | Yes | Login name. |
| `password` | No | Password. Set `password`, `privateKey` or both; with neither the deploy fails. |
| `privateKey` | No | Private key, PEM or OpenSSH text. |
| `passphrase` | No | Passphrase for an encrypted `privateKey`. |
| `remoteDirectory` | Yes | Remote directory to poll. |
| `filePattern` | No | Glob for the files to read, `*` by default. An empty pattern refuses to deploy. Case-sensitive, as for FILE: `*.hl7` does not match `A.HL7`. |
| `ignoreDot` | No | On by default: names starting with `.` are never read or deleted, as in Mirth. `false` reads them. |
| `pollingIntervalMs` | No | Milliseconds between polls, a whole number from 100 to 2147483647. Defaults to 5000. |
| `afterProcessing` | No | `DELETE` (default), `MOVE` or `NONE`. The default deletes the remote file after the pipeline accepts it. |
| `moveToDirectory` | No | Remote directory for `MOVE`, created if missing. Required when `afterProcessing` is `MOVE`. A file already there is not replaced. |
| `minFileAgeMs` | No | Skip files younger than this, so a file still being uploaded is not read; 1000 by default. Checked when the folder is listed, and again for a file that changed before its turn. |
| `strictHostKey` | No | On by default. See security. |
| `hostKey` | Yes | Server's base64 public key. Deploy requires it while `strictHostKey` is on; only `strictHostKey` false lets it be empty. |
| `charset` | No | Character set to decode the file: `utf-8` (default), `latin1`, `ascii` or `utf16le`, in any case; `UTF-8`, `utf8`, `ISO-8859-1`, `US-ASCII` and `UTF-16LE` are read as those. Any other name refuses to deploy. Bytes that are not valid in it are marked, [as for FILE](#file-what-it-does), so prefer `MOVE` to `DELETE`. |

### SFTP as a destination

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | SFTP server. |
| `port` | No | SSH port, 22 by default, 1 to 65535. |
| `username` | Yes | Login name. |
| `password` | No | Password. Set `password`, `privateKey` or both; with neither the deploy fails. |
| `privateKey` | No | Private key, PEM or OpenSSH text. |
| `passphrase` | No | Passphrase for an encrypted `privateKey`. |
| `remoteDirectory` | Yes | Remote directory to write to; created if missing. |
| `fileNameTemplate` | No | File name, `${messageId}.dat` by default. Only `${messageId}` and `${timestamp}` are filled; any other placeholder, or an empty name, refuses to deploy. |
| `tempFileEnabled` | No | On by default: write under a temporary name, then rename. Not used for an append. Off writes under the final name, where a partner can read half a file. |
| `appendMode` | No | `true` appends to the remote file instead of replacing it. An append that is cut off [is not sent again](#file-security). |
| `strictHostKey` | No | On by default. See security. |
| `hostKey` | Yes | Server's base64 public key. Deploy requires it while `strictHostKey` is on; only `strictHostKey` false lets it be empty. |

### SFTP limits

- No `${originalFilename}` in `fileNameTemplate` (D-219 in [DECISIONS.md](../progress/DECISIONS.md)).
- The destination writes UTF-8 text only; it has no `charset` or binary setting.

## DATABASE

### DATABASE: what it does

The source runs `selectQuery` on each poll and sends every row as a JSON message, at most 1,000 rows per poll ([some queries send all of them](#database-limits)); it can then run `updateQuery` to mark rows as read. The destination runs `query` once per message. `${name}` parameters in a query are sent as bound parameters, never pasted into the SQL. A `selectQuery` takes none.

The name in `${name}` is everything between the braces, without surrounding spaces, and is one key, never a path: `${patient-id}` and `${a.b}` are the columns or variables with exactly those names. A name between quotes is a parameter too, but [not on SQL Server](#database-on-sql-server). A null is a value and is written as NULL: a null field of JSON content, or a variable that a script set to null.

A destination whose query names something the message does not have sends nothing. It ends in ERROR, which names the variable, and no queue retries it. For a field that a message may lack or leave empty, have a script set a null: `$c('middleName', msg.get('PID.5.3') || null)`. Without the `|| null`, a field that is absent gives `undefined`, which takes the variable away if it was set before, and an empty one gives an empty text. A variable set to `NaN`, `Infinity` or a date that is not valid is bound as its name in text (`NaN`, `Invalid Date`), never as NULL. A text column stores that text, a PostgreSQL floating-point or `numeric` column takes `NaN` and `Infinity` (`numeric` takes `Infinity` from version 14), and a column that refuses it ends the destination in ERROR. A MySQL server that does not run in strict mode refuses nothing and stores 0 in a column of numbers. So check a number before you put it in a map.

A name in `updateQuery` is looked up in this order (D-516), with `updateMode` `ALWAYS` or `ON_SUCCESS`:

1. The row's column of that name. Upper and lower case count only when two columns differ by nothing else: then the one written like the name is taken, and when neither is, the row is not marked.
2. The script maps, as they are when the last script of the row's message has run: the response map, the channel map, the connector map, the global channel map, the global map and the configuration map. The first that has the name is used. That is Mirth's order, and not the one a destination takes a variable in, which starts with the connector map. So a script can say what the row is marked with: `$c('note', 'sent')` for `UPDATE orders SET note = ${note} WHERE id = ${id}`.

When nothing has it, the row is not marked. Each poll that returns the row logs an ERROR which names it, and does not send the row again until the server restarts or the channel is deployed again. So set the variable for every message, in the preprocessor or before the filter decides when a message can be filtered, and set it to null where the column should become NULL. A message that a script failed on has what the scripts before it set. A channel that answers on receipt marks a row before its message runs, so it can only name columns.

It talks to PostgreSQL, to MySQL or MariaDB and to Microsoft SQL Server, picked with `vendor` (D-259 in [DECISIONS.md](../progress/DECISIONS.md), [D-588](../progress/decisions/D-588.md)). What is different on SQL Server is in [DATABASE on SQL Server](#database-on-sql-server). Any other vendor, such as Oracle, refuses to deploy. It is tested against PostgreSQL 17, MySQL 8.4, MariaDB 11.4 and SQL Server 2022.

With `ALWAYS` or `ON_SUCCESS`, `compareColumns` says which columns tell the source that a row is the one it sent (D-614). Name the key and at least one column that changes whenever somebody corrects the row, and compare each of them in `updateQuery`; the deploy refuses a statement that does not name them. Then the database marks a row only while it is still what was sent:

```sql
-- selectQuery, with compareColumns "id, version"
SELECT id, version, note FROM orders WHERE sent = false
-- updateQuery
UPDATE orders SET sent = true WHERE id = ${id} AND version = ${version}
```

- **What to use as the version.** Best is a number that the application counts up with every correction. A time that every change sets does as well (on MySQL `DATETIME(6) ON UPDATE CURRENT_TIMESTAMP(6)`; a time in whole seconds misses a second change within one), and so does a `ROWVERSION` column on SQL Server. On PostgreSQL every table has one: `SELECT id, xmin::text AS version` and `AND xmin::text = ${version}`.
- **The version must change only when somebody corrects the row.** `xmin`, `ROWVERSION` and `ON UPDATE` change with every write. Do not use them when `selectQuery` writes to the rows it returns (`UPDATE ... RETURNING` or `OUTPUT`): each row is sent twice after a lost connection. Nor when `updateQuery`, or a trigger that it fires, writes to other rows that wait to be sent, such as a counter on all lines of an order: each row that is marked then has the others sent once more, in every poll.
- **Without a version**, name the columns that people correct, and compare them exactly. A plain comparison of text is not exact on MySQL, MariaDB and SQL Server: to them `Muller` and `Müller`, `Smith` and `SMITH`, or a name with a space at its end can be the same, so such a correction is marked as sent and never sent. NULL is a second trap, since it equals nothing. These compare a text exactly, NULL included:

  ```sql
  -- PostgreSQL
  AND note IS NOT DISTINCT FROM ${note}
  -- MySQL and MariaDB
  AND CAST(CONVERT(note USING utf8mb4) AS BINARY) <=> CAST(CONVERT(${note} USING utf8mb4) AS BINARY)
  -- SQL Server
  AND EXISTS (SELECT CAST(CAST(note AS nvarchar(max)) AS varbinary(max)) INTERSECT SELECT CAST(CAST(${note} AS nvarchar(max)) AS varbinary(max)))
  ```

- **The key alone is not enough**: a corrected row would look like the one that was sent. The deploy refuses a single name, but it cannot tell that two names are both of the key.
- **Together they must be different for each row of a poll.** When two rows have the same values, the poll fails with an ERROR and sends none. For the lines of an order, name the line number too.
- When an `UPDATE`, `DELETE`, `INSERT` or `MERGE` finds no row, that row is not marked. It is sent again when the columns have changed. While they read the same it is not, and the log has a WARN, or an ERROR for a row that an earlier poll sent: the statement compares with something the database does not hold, such as a time that the query rounded or a `FLOAT` on MySQL.
- **A procedure or function that marks the row must raise an error when it finds no row.** Nothing else tells the source, which otherwise takes the row for marked and sends it again at every poll. The deploy refuses several statements in `updateQuery`, because the database then does not say which of them found the row.
- **Left empty**, all columns are compared, and two things can go wrong when a poll loses its connection or its transaction. A row is sent twice when `selectQuery` returns something new each time, such as `now()`. And when `selectQuery` may mark rows itself (a procedure, `UPDATE ... RETURNING`, a function of your own), a correction that somebody makes at that moment can be marked as sent without being sent: when the channel is stopped or halted just then, and on SQL Server for a row whose update ended the transaction. A channel imported from Mirth has it empty.

With `updateMode` `ONCE`, `updateQuery` runs once per poll and marks all rows, as "Once" does in Mirth (D-518). Choose it for a statement that does not name the row, such as `UPDATE orders SET sent = true WHERE sent = false`:

- The poll first sends every row that `selectQuery` returns, however many there are. Only when all of them are stored does the statement run. A query that returns no row runs no statement, where Mirth runs it all the same.
- When a row could not be stored, or the poll was stopped or failed, no row is marked. Mirth runs the statement even then, and so loses rows. The next poll sends only the rows that are left or have changed, and then the statement runs. So a query that returns something new at every poll, such as `now()`, sends every row again after a failed poll. Of rows that read the same, one more than before is a new one, but which of them is not told apart: let the query return a key. The source reports the failure, as it does for a poll that fails. After a restart of the server or a new deploy the rows that were sent and not marked are sent again, and so are they when the connection breaks before the database has answered the commit.
- A row that the statement marks and the query did not return is never sent. So give both the same condition, and use no `LIMIT`. The deploy refuses a query with `SKIP LOCKED`.
- On PostgreSQL the statement sees the table as it was when the poll began. A row that was added since waits for the next poll. When one was changed since, the statement marks nothing, and the poll runs again and sends the changed row. Only `TRUNCATE` removes rows that were added since. If the channel itself writes to the rows it reads, leave the columns it writes out of `selectQuery`: with one in it whose value is new each time, such as a time, every poll sends all of them again, marks none and logs an ERROR. On MySQL and MariaDB a row that is added, changed or falls due (`due <= NOW()`) while the poll runs can be marked without being sent, as in Mirth.
- The statement has no row and no message, so the deploy refuses one with a `${name}`. Write the value, or a function of the database such as `now()`, which on PostgreSQL is the time the poll began.
- The query is sent as you wrote it, without a lock. It must be one that only reads: PostgreSQL refuses `UPDATE ... RETURNING` here. Two sources on one table each send every row.
- The poll is one transaction until its last message is processed. Until then the database holds back a change to the table's structure, and what comes after it.

`ON_SUCCESS` with a statement that finds the row by its key, such as `WHERE id = ${id}`, has none of these gaps and is the safe choice.

A server that ends connections, as a restart or a failover does, costs the channel no more than the poll or the message that was using one: that poll fails and is run again at the next interval, a failed message is retried as the destination's queue says, and the next query opens a new connection. For PostgreSQL the log has a warning, with the host and the database, when the server ends a connection that no query is running on; one that ends during a query is that query's error.

How a value stands in a message (D-365):

- A PostgreSQL `date` is `2026-01-15`, a `timestamp` is `2026-01-15T00:30:00.123456`, in no time zone, and a `timestamptz` is the instant in UTC, `2026-01-15T08:30:00.123456Z`. Three to six digits of a second, whatever the time zone of the server. A value outside those forms (`infinity`, a year before 1 or after 9999, a `DateStyle` other than ISO) is the database's own text. MySQL dates and times are the database's own text.
- A `bigint`, a `numeric` (in an array too) and a MySQL `DECIMAL` are text. So is a number inside a `json` or `jsonb` value that JavaScript cannot hold (MySQL: a whole number), and a `NaN` or `Infinity`, also as a coordinate of a `point` or `circle`. Other numbers are numbers.
- The same text goes back in `updateQuery`, so a row can be found by its time.

A statement that takes too long is stopped by the database, so a failed statement does not take effect later. PostgreSQL gives it 30 seconds. MySQL gives a source's statement 30 and a destination's 25: the server ends a wait for a lock and a long SELECT by itself, and for any other statement the connector sends `KILL QUERY` on a second connection as the same user. A statement that ends all the same is reported as it ended. The `KILL` is not sent when the server behind the second connection is another one, or a proxy numbers the connections itself. When the server gives no answer for 5 seconds more, or the connection is lost, nobody knows whether the statement took effect; on MySQL the error then says that it may. What a stopped MySQL statement had already done stays only where MySQL cannot undo it: in a table without transactions, such as MyISAM, and, unless `useTransaction` is on, in the statements a stored procedure had finished.

A statement leaves nothing behind for the next one: what it sets for its session (`SET`, `SET ROLE`, `USE`, `LOCK TABLES`, a lock of `GET_LOCK` or `pg_advisory_lock`, a temporary table) is gone after it, and `autocommit` is on. The exception is what a trigger, a view, the default of a column or the like does, and on MySQL and MariaDB a role that a procedure chooses with `SET ROLE`: those can stay for a later statement. The statements of one transaction do share what they set. A destination without `useTransaction` whose statement or procedure begins a transaction and does not end it fails, and what it wrote in it is undone. PostgreSQL takes several statements in one text only when the text has no `${...}`, as each of those is a parameter. A statement for which no connection is free within 10 seconds fails without having run.

#### DATABASE on SQL Server

`vendor` `sqlserver` talks to Microsoft SQL Server (D-588, D-589, D-590). The tests run against SQL Server 2022. What this page says of all databases holds here too, except as follows.

**Connecting**

- `host` can name an instance: `server\LAB`. The server is then asked for the port of the instance (SQL Server Browser, UDP port 1434), and `port` is not used. If a firewall blocks that, give `host` without the instance and its port.
- The user must be a SQL Server login. A Windows login (`DOMAIN\user`) is refused, and there is no sign-in with Microsoft Entra.
- With `tls` on, the certificate must be one that Node trusts and that is for `host`. There is no setting to trust any certificate, as Mirth's `trustServerCertificate`. A SQL Server that nobody gave a certificate makes one for itself, which is refused: [give it one](https://learn.microsoft.com/en-us/sql/database-engine/configure-windows/configure-sql-server-encryption). For one of a private CA, set `NODE_EXTRA_CA_CERTS` for the GalvaniGraph server.
- With `tls` off, everything is readable on the network, the password too: the login only obscures it. Mirth's driver encrypts the login even then. A server that takes encrypted connections only refuses, and the error says to turn on `tls`.

**Parameters**

- A `${name}` becomes `@p1`, `@p2` and so on. Do not put it in quotes: `'${mrn}'` or `'MRN ${mrn}'` would store the text `@p1`, so the deploy refuses it. Write `CONCAT('MRN ', ${mrn})`.
- Text, numbers and times are sent as text (`nvarchar`), and SQL Server converts them to the type of the column. Where it wants a number and has no column to go by, convert it: `TOP (CAST(${n} AS int))`. A search in an indexed `varchar` column can miss the index unless you write `CAST(${mrn} AS varchar(20))`, with the length of the column.
- For a column of bytes write `CAST(${photo} AS varbinary(max))` when the value can be null: SQL Server refuses a null text there.
- A date is read as the language of the login says. With a British or French login, `2026-03-04` in a `datetime` or `smalldatetime` column is 3 April. Write `CAST(${born} AS date)`, or send `2026-03-04T00:00:00`, which every language reads the same. A `date` or `datetime2` column has no such trouble.

**Values in a message**

| Type | In the message |
|---|---|
| `date` | `2026-01-15` |
| `datetime`, `smalldatetime`, `datetime2` | `2026-01-15T00:30:00.123`, in no time zone, with three to seven digits of a second |
| `datetimeoffset` | `2026-01-15T00:30:00.123+05:30`, with the offset that was stored |
| `time` | `00:30:00.000` |
| `bigint`, `decimal`, `numeric`, `money`, `smallmoney` | Text, with every digit |
| `int`, `smallint`, `tinyint`, `float`, `real` | A number |
| `bit` | `true` or `false` |
| `binary`, `varbinary`, `rowversion` | `{"type": "Buffer", "data": [...]}`; for text, select `CONVERT(varchar(max), photo, 2)`, which is hex |
| `uniqueidentifier`, `xml`, `char`, `nvarchar` and other text | Text |

A column without a name, such as `count(*)`, is `column1`, by its place in the query. What `FOR JSON` or `FOR XML` returns is one row with one `column1`.

**What `selectQuery` can be**

- One `SELECT`, also with `WITH` queries. With `NEVER`, `ALWAYS` and `ON_SUCCESS` a poll takes at most 1,000 rows of it, also when it calls a function, because functions cannot write in SQL Server.
- A procedure (`EXEC due_orders`) or several statements (`DECLARE @day date = GETDATE(); SELECT ... WHERE day = @day`), with any `updateMode`. All rows of the first result are sent, and read into memory. The deploy refuses a text in which two statements, parted by a `;`, each return rows.
- `UPDATE TOP (100) orders SET sent = 1 OUTPUT inserted.* WHERE sent = 0`, with `NEVER`, takes and marks rows in one step. On a table with a trigger SQL Server wants `OUTPUT ... INTO`.

**Locks, with `ALWAYS` and `ON_SUCCESS`**

- The source adds `WITH (UPDLOCK, ROWLOCK)` to each table whose rows the query returns, also in a `WITH` query, a subquery in `FROM` and each part of a `UNION`. It also holds the rows of a query with `GROUP BY` or `DISTINCT`. A query with `UPDLOCK`, `XLOCK` or `TABLOCKX` of its own is sent as written.
- A second source on the table waits for the first, up to 30 seconds, and then takes the rows after it. It does not skip the locked rows, because SQL Server leaves them out of each table by itself, before it joins them: an order whose patient is locked would come without the patient. For sources that work side by side on one table, write `WITH (UPDLOCK, READPAST, ROWLOCK)` on it yourself.
- Give the query an index for its `ORDER BY`. Without one, SQL Server reads and locks every row that the condition finds, or the whole table, so writers wait until the poll is done.
- The deploy logs a WARN when the lock may hold none of the rows: for a query with `NOLOCK`, `READUNCOMMITTED` or `SNAPSHOT`, for one that reads only a function or a table of another server, and for a procedure or several statements, unless it is one statement that writes.
- When `updateQuery` fails for a row, SQL Server can end the transaction of the whole poll. The source then polls again at once, and from then on that row is marked after the others, and holds up none of them. If someone corrected it meanwhile it is not marked, and the next poll sends the correction. A procedure or several statements cannot be asked again for this, so of those the row is marked all the same, unless [`compareColumns`](#database-what-it-does) is set. Where rows are corrected while they wait, set it, or let the query be one `SELECT`.

**`ONCE`**

- When the database allows snapshots, `ONCE` works as on PostgreSQL: a row that was added while the poll ran waits for the next one, and when one was changed, nothing is marked and the poll runs again. Ask for `ALTER DATABASE lab SET ALLOW_SNAPSHOT_ISOLATION ON`.
- Otherwise a row that is added or changed while the poll runs can be marked without being sent, as in Mirth. The same holds for a query that reads a second database which does not allow snapshots.
- The deploy refuses a query with `READPAST`.

**The destination**

- The response is the number of rows that the last statement wrote, without those of a trigger. It is `0` when the text has `SET NOCOUNT ON`.
- With `returnGeneratedKeys` it is the rows of the first result: write `INSERT INTO orders (mrn) OUTPUT inserted.id VALUES (${mrn})`, or, on a table with a trigger, end the text with `; SELECT SCOPE_IDENTITY() AS id`.
- `query` can be several statements. They are all or nothing only with `useTransaction`. A text that begins a transaction and does not end it is undone, and the message ends in ERROR.
- A procedure is called as `EXEC store_result ${mrn}, ${value}`, not `{call store_result(...)}`.

**Time limit**

A statement of the source is stopped after 30 seconds and one of the destination after 25, also while it waits for a lock. What it did is then undone, except for the statements before it in a text without a transaction. When the server does not confirm the stop within 5 seconds, or the connection is lost, the error says that the statement may still take effect. A commit is not stopped.

### DATABASE security

Set `tls` to true to connect over TLS. The database server's certificate is then verified against the Node trust store, and an untrusted one fails the connection. So does one that is not for `host`: set `host` to a name (or an address) the certificate has. With `tls` off the connection, and the PHI in it, is plaintext.

MySQL 8 keeps the logins it has seen in memory, and forgets them when it restarts, when the user's password changes and at `FLUSH PRIVILEGES`. The next login of that user (one with `caching_sha2_password`, the default) must send the password itself, which needs TLS or, without it, the public key of the server to encrypt it with. So a MySQL connection without `tls` that has no `serverPublicKey` can work for months and then fail after the server restarts, with an error that names both settings. The server asks in the same way when the username or password is wrong, so without TLS or a key that is the same error, and not `Access denied`: check them first when the connection is new. Turn on `tls`, which protects the PHI as well, or set `serverPublicKey` to the value that `SHOW STATUS LIKE 'Caching_sha2_password_rsa_public_key'` gives on the server, from `-----BEGIN PUBLIC KEY-----` to `-----END PUBLIC KEY-----` with its line breaks (end the statement with `\G` in the `mysql` client). `public_key.pem` in the server's data directory holds the same key unless its configuration names another file; never use `private_key.pem`, which is refused. Get it over a connection you trust, such as on the server itself: whoever can put a key of their own there can read the password. The connector never asks the server for its key, because anyone on the network in between could answer (D-418). A server that is given a new key pair refuses the login as `Access denied` until the setting has the new key. While the server remembers the login, the key is not used, so Test Connection succeeds without it, or with a wrong one. A user with the older `sha256_password` needs `tls` or the key at every login.

On MariaDB the login can be one with `mysql_native_password` or with `ed25519`, with `tls` and without (D-698). An `ed25519` user needs a password. Logins with PAM, GSSAPI (Kerberos), `unix_socket` or `parsec` do not work: the error of a plugin that the connector does not have names it ("unknown plugin ..."), and then the way round is a user with `ed25519` (`CREATE USER galvani IDENTIFIED VIA ed25519 USING PASSWORD('...')`, after `INSTALL SONAME 'auth_ed25519'`). Neither login sends the password, but without `tls` whoever listens in can try out passwords against what was sent, so use a long random one, and `tls` for the PHI anyway. `serverPublicKey` does nothing on MariaDB.

### DATABASE as a source

| Property | Required | Notes |
|---|---|---|
| `vendor` | No | `postgresql` (default), `mysql` or `sqlserver`. MariaDB uses `mysql`. Any other value refuses to deploy. |
| `host` | Yes | Database server. For SQL Server also `server\INSTANCE`. |
| `port` | No | 1 to 65535. Defaults to the vendor's port, 5432, 3306 or 1433; the editor fills it in. |
| `database` | Yes | Database name. |
| `username` | No | Database user. Deploy does not check it. Left empty, PostgreSQL connects as the `PGUSER` environment variable or the server process's operating system user, and MySQL and SQL Server connect with no user name. Set it. |
| `password` | No | Password, if the database asks for one. |
| `selectQuery` | Yes | Query that returns the rows to send. With `ALWAYS` or `ON_SUCCESS` it is sent with `FOR UPDATE SKIP LOCKED`, so two sources cannot take the same row of a table it reads; a query with a `FOR UPDATE` of its own is sent as written, and `FOR SHARE` becomes `FOR UPDATE`, as does `LOCK IN SHARE MODE` on MySQL and MariaDB. With `OF`, either locks only the tables it names. A lock of its own says what a poll does about a row that another source holds: `SKIP LOCKED` leaves it out, `NOWAIT` fails the poll at once, and `WAIT n` (MariaDB) waits at most n seconds and then fails it. With none of them the poll waits. A failed poll is logged, and the next one tries again. SQL Server has [other locks](#database-on-sql-server). |
| `updateQuery` | No | Statement that marks rows as processed, run when `updateMode` says. With `ALWAYS` and `ON_SUCCESS` it can name the row's columns and what scripts set for the message; with `ONCE` it can name nothing ([above](#database-what-it-does)). Required unless `updateMode` is `NEVER`. |
| `updateMode` | No | When `updateQuery` runs: `NEVER` (default), after each row (`ALWAYS`), after each row that was stored (`ON_SUCCESS`), or once after all rows of a poll were stored (`ONCE`, [above](#database-what-it-does)). With `NEVER`, the next poll returns the same rows again unless `selectQuery` excludes them. |
| `compareColumns` | No | With `ALWAYS` and `ON_SUCCESS`: the row's key and what changes with every correction, with commas between them, such as `id, version` ([above](#database-what-it-does)). `updateQuery` must compare each. Empty compares all columns. The other modes ignore it. |
| `pollingIntervalMs` | No | Milliseconds between polls, a whole number from 100 to 2147483647 (about 24.8 days). Defaults to 5000. |
| `rowFormat` | No | `JSON`, the only format. |
| `tls` | No | `true` connects over TLS with certificate verification. `true` or `false` only. |
| `serverPublicKey` | No | MySQL without `tls` only: the public key of the server, in PEM form, which a login needs after the server restarts. See [DATABASE security](#database-security). The other databases ignore it, and so does a connection with `tls` on. |

### DATABASE as a destination

| Property | Required | Notes |
|---|---|---|
| `vendor` | No | `postgresql` (default), `mysql` or `sqlserver`. MariaDB uses `mysql`. |
| `host` | Yes | Database server. For SQL Server also `server\INSTANCE`. |
| `port` | No | 1 to 65535. Defaults to the vendor's port; the editor fills it in. |
| `database` | Yes | Database name. |
| `username` | No | Database user. Deploy does not check it; left empty, the drivers fall back as for the source. Set it. |
| `password` | No | Password, if the database asks for one. |
| `query` | Yes | Statement run for each message. |
| `useTransaction` | No | `true` runs the statement in a transaction. |
| `returnGeneratedKeys` | No | `true` makes the response a JSON array instead of the affected row count, which for a `CALL` that returns a result is the number of rows in the first one. On PostgreSQL it holds the rows the statement returns, which is `[]` unless the query has a `RETURNING` clause (such as `RETURNING id`). On MySQL a write gives `[{"insertId": <n>}]` with the first generated id, or `[]` when no id was generated; a `SELECT` gives its rows, and a `CALL` those of the first result of the procedure. For SQL Server see [above](#database-on-sql-server). |
| `tls` | No | `true` connects over TLS with certificate verification. `true` or `false` only. |
| `serverPublicKey` | No | MySQL without `tls` only: the public key of the server, in PEM form, which a login needs after the server restarts. See [DATABASE security](#database-security). The other databases ignore it, and so does a connection with `tls` on. |

A key neither table lists refuses to deploy, naming the key.

### DATABASE limits

- No Oracle. A Mirth channel on it imports with a warning but refuses to deploy.
- What these limits say of locks, `CALL` and queries that write is for PostgreSQL and MySQL. [DATABASE on SQL Server](#database-on-sql-server) has its own.
- One poll sends at most 1,000 rows of a query that only reads; the rest wait for the next poll. PostgreSQL neither sends the rest to GalvaniGraph nor locks it, but for the search described below for a row that could not be marked. MySQL and MariaDB send no more than 1,000 either, unless the query has a higher `LIMIT` of its own: then all of those are read into memory and locked. They can also lock rows that are not sent, as when no index gives the order the query sorts by. With `NEVER` the query must leave out the rows that were sent, or each poll sends the same 1,000 and the rows after them never go; the log has a WARN for the first poll after a start that reads 1,000.
- A query that may mark rows itself is not cut, because a row it marked and did not send would be lost (D-563): the poll sends every row it returns, and GalvaniGraph holds them all in memory. That is a query with another first word than `SELECT`, `WITH`, `TABLE` or `VALUES` (`UPDATE ... RETURNING`), one with the word `INSERT`, `UPDATE`, `DELETE`, `MERGE` or `INTO` in it (a `WITH` that writes, `SELECT ... INTO`), and one that calls a function which is not a common one of the database, such as `SELECT * FROM take_orders()`. This is read from the text, so a harmless query can count as one too, for example one with a function of your own, a list of columns (`WITH due (id) AS`) or a column named `update`. With `NEVER` the database has a say as well: a query whose text only reads runs in a read-only transaction, and one that the database refuses there, because a view in it calls a function that writes or because it has a `FOR UPDATE` of its own, runs again outside of one and is not cut. With `ALWAYS` and `ON_SUCCESS` the added lock rules that out, and a function that only a view, an operator or a cast calls is not noticed: call it in the query, or put the limit in it. A function that catches the refusal and goes on, as with `EXCEPTION WHEN OTHERS`, marks nothing with `NEVER`, and its rows are sent at every poll: call that one in the query too. For the first poll after a start that returns more than 1,000 rows the log has a WARN. Put a limit inside the statement or the function that marks the rows: `UPDATE orders SET sent = true WHERE id IN (SELECT id FROM orders WHERE NOT sent ORDER BY id LIMIT 1000 FOR UPDATE SKIP LOCKED) RETURNING *`.
- The deploy refuses a `selectQuery` of more than one statement.
- With `ALWAYS` and `ON_SUCCESS` the source adds a lock to `selectQuery`, and a database takes one only on a query. So the deploy refuses a statement such as `CALL`, or `UPDATE ... RETURNING` without a `FOR UPDATE` in it. On PostgreSQL it refuses every such statement with `ONCE`, which reads through a cursor. Use `NEVER` when the statement marks its rows and returns them too, or write a `SELECT` whose rows `updateQuery` marks. A procedure on PostgreSQL returns at most one row, of its `OUT` values, so `CALL` rarely helps there: with `NEVER`, select from a function that marks its rows and returns them (`SELECT * FROM due()`). PostgreSQL does not take the lock on every query either: not with `GROUP BY`, `HAVING`, `DISTINCT`, `UNION`, an aggregate or a window function, nor on the optional side of a `LEFT JOIN`. Such a query deploys, and each poll fails with the reason in the log.
- On MySQL and MariaDB a function takes no space before its parenthesis: `COUNT (*)` is a syntax error, unless the server's own `sql_mode` has `IGNORE_SPACE`. MariaDB's JDBC driver allows the space, so a query from a Mirth channel that used it (`jdbc:mariadb:`) may have to lose it.
- On MySQL and MariaDB a `selectQuery` can be a `CALL`, with `NEVER` or `ONCE`. The source sends the rows of the first result the procedure returns, as Mirth does, and none when it returns no result.
- With `ONCE` one poll sends every row. PostgreSQL gives them in parts. From MySQL and MariaDB GalvaniGraph reads them into memory at once, so a very large backlog can use up the memory that all channels share: work it off before the channel starts, or mark each row by its key with `ON_SUCCESS`. Never put a `LIMIT` in the query with `ONCE`: its statement would mark the rows that are left.
- While a row could not be marked and a poll does not return it, each such poll reads the result once more, without a lock, until it finds the row or the result ends. PostgreSQL gives it in parts; from MySQL and MariaDB all of it is read into memory.
- With `ONCE` the statement has the same time limit as any other. When it needs longer to mark a large backlog, each poll fails and says so; run the statement by hand once.
- The added lock does not reach the rows of a `WITH` query or, on MySQL, of a subquery in `FROM`, and the database does not say so. Such a query needs a `FOR UPDATE SKIP LOCKED` of its own in there, or two sources can take the same row. A `FOR UPDATE` in a subquery of a condition counts as the query's own. With `ALWAYS` or `ON_SUCCESS`, the deploy (and Test Connection) logs a WARN naming why when the query has a `WITH` query or, on MySQL, a subquery after `FROM`, `JOIN` or a comma without such a lock of its own, has its only `FOR UPDATE` in a subquery of a condition or a column (or only `FOR KEY SHARE`, which other sources hold too), uses `UNION`, `INTERSECT` or `EXCEPT`, or locks with `OF`, which holds only the tables it names; the channel deploys all the same. It reads the text only, so it can warn about a query whose rows are held (a `WITH` query that only filters a table the main query reads, a column subquery on MySQL). It cannot see a view or a function in `FROM`: PostgreSQL locks no rows a function returns, and on MySQL a lock may not reach a view's rows.
- With `ALWAYS` or `ON_SUCCESS`: when `updateQuery` fails for a row whose message was stored, the row is not sent again: each poll that returns it tries the update again, and logs an ERROR while it fails. A row that comes back with different content is a new row, so a `selectQuery` that returns something new at every poll, such as `now()`, sends it every time, unless [`compareColumns`](#database-what-it-does) leaves that column out. A row that the query stops returning and returns later is sent again: one that a `LIMIT` pushes out, for example. One that is missing because another transaction holds it is not, unless the `selectQuery` itself writes (`UPDATE ... RETURNING`). A restart of the server or a deploy of the channel forgets which rows were sent and sends each such row once more, and a second source on the same table sends it once as well.
- With `ALWAYS` or `ON_SUCCESS`: when the connection breaks while a poll holds its rows, or the database ends its transaction for a deadlock, the source polls again at once and marks the rows it had sent, but only those that still read the same (D-613). One that somebody corrected meanwhile is sent again with the correction. When that poll fails too, or the database still holds the rows, they wait for the next one, and a second source, a stop or a crash before it sends them again. A `selectQuery` that returns something new each time, such as `now()`, an age or the time at which it took the row, has its rows sent twice then: leave such a column out, or name the others in [`compareColumns`](#database-what-it-does). When the channel is stopped or halted at that moment, a query that may mark rows itself has its rows marked without this comparison, unless `compareColumns` is set. The log has a WARN with the number of rows that were sent and are not marked, which the next start sends again. To have a row sent once more after such an error, reprocess its message. One that you put back in the table instead can be marked without being sent, until a poll has found it gone, when it still reads the same in the columns that `selectQuery` returns, or in those of `compareColumns`.
- A stop waits for the row being processed and takes no more rows. A halt does not wait. With `ALWAYS` and `ON_SUCCESS` that row is still marked when its message is done. With `ONCE` none is marked, unless it was the poll's last row.
- With a query that may mark rows itself a stop waits until the poll has sent all of them, but a server that shuts down waits 30 seconds at most. With `NEVER` the rows that such a query marked and that were not sent by then are lost, as they are when the server crashes: keep the limit low, or let the query only read and mark each row by its key with `ON_SUCCESS`. After a halt with `NEVER` the rows of such a query that were not sent are lost, and the log has an ERROR with their number; with `ALWAYS` and `ON_SUCCESS` what the query wrote is undone, and the next start reads them again.
- The only row format is JSON.

## JAVASCRIPT

### JAVASCRIPT: what it does

The source runs a script on a timer and sends each value it returns as a message: a string is one message, an array is one message per item, and an empty string, null or undefined sends nothing. A number is sent as text (`NaN` and `Infinity` are null), an object or an array inside the array as JSON, and a message from `parseHL7` as its HL7 text. An item that holds no message is skipped, and a warning in the log counts them: empty text, null, undefined, `true` or `false` in an array, and an object or array without data, which is also what a promise in an array becomes that the script did not await. Skipped items other than empty text raise a `SOURCE_CONNECTOR` alert by the rules of [a source that cannot poll](#every-source), once for as long as the polls go on leaving items out and again each hour, but apart from the alert of a script that fails, so neither hides the other. Return empty text, or leave the item out, where there is nothing to send. A message that could not be recorded is not sent again, and raises a `SOURCE_CONNECTOR` alert at each poll that loses one, held back only by the alert's own interval, a minute unless you set another. Both alerts say how many there were and not what they held. The destination runs a script with the message in scope, and the script's return value becomes the response: text as it is, a number, `true` and `false` as text, an object or an array as JSON, a message from `parseHL7` as its HL7 text, and null or undefined as an empty response. A promise inside a returned object or array that the script did not await is `{}`.

A stop or a pause waits for the script under way and for every message it returned, however long that takes, because nothing else holds what a script returned. A halt does not wait: what is not sent yet is kept, with a warning in the log that counts it, and the next start sends it before the script runs again. A redeploy or a restart after the halt loses it, with an error in the log and a `SOURCE_CONNECTOR` alert that count it when the channel is undeployed. A message that cannot be recorded while the channel stops raises that alert too. Items skipped while it stops are in the log only. A server that stops has 30 seconds for all its channels, and what a script returned and is not sent by then is lost.

Both run in the engine's script sandbox, with the same bridges as transformers. See [scripting-api.md](./scripting-api.md).

### JAVASCRIPT security

The script runs inside the server. Whatever it reaches through the script bridges uses the security of that bridge, such as an HTTPS URL for `httpFetch`. The sandbox limits what a script can do, but it is not a security boundary against a hostile author: only give script access to people you would trust with the server.

### JAVASCRIPT as a source

| Property | Required | Notes |
|---|---|---|
| `script` | Yes | Script whose return value is sent. An empty or blank script refuses to deploy. It runs with no message (`msg`, `tmp` and `rawData` are empty), and sees `channelId` and `channelName`. |
| `scriptLanguage` | No | `JAVASCRIPT` or `TYPESCRIPT`; any other value refuses to deploy. Missing means JavaScript. A TypeScript script with type errors refuses to deploy. |
| `pollingIntervalMs` | No | Milliseconds between runs, a whole number from 100 to 2147483647 (about 24.8 days). Default 5000. |

### JAVASCRIPT as a destination

| Property | Required | Notes |
|---|---|---|
| `script` | Yes | Script run for each message. An empty or blank script refuses to deploy. It sees `msg` parsed for the channel's data type, or for that of the [outbound template](scripting-api.md#outbound-templates) it was made from, `channelId`, `channelName` and `connectorMessage` (the message being sent, with its ids and content), and it has the [maps](scripting-api.md#maps) of the message. |
| `scriptLanguage` | No | `JAVASCRIPT` or `TYPESCRIPT`; any other value refuses to deploy. Missing means JavaScript. A TypeScript script with type errors refuses to deploy. |

### JAVASCRIPT limits

- No Rhino, E4X or Java API emulation: what a Mirth script does with Java classes has to be [written anew](mirth-scripts.md#what-is-marked).

## CHANNEL

### CHANNEL: what it does

A CHANNEL destination hands the message to another GalvaniGraph channel's CHANNEL source in memory, on the same server, without a network hop. With `waitForResponse` on, the destination's response is the target channel's response; otherwise it is `messageId=<n>` for the message the target created.

The target's response mode decides what the send reads, as it does for a script's `routeMessage` (D-480). With "On receipt", and with "None", the send is SENT for every message that the target has stored; neither gives a response, so the destination's response is `messageId=<n>` then also with `waitForResponse` on. That is for channels only: an HTTP sender to a channel with "None" still reads the status code of an error. With "After source transformer" it is an ERROR when the target's scripts before its destinations fail, and SENT when a destination or the postprocessor fails after that. With any other mode each of these is an ERROR. **What fails in a target that does not report it shows and alerts only there**, so give such a target an alert of its own. With "On receipt" the send returns as soon as the target has stored the message (D-501). In every other mode it waits for the target's whole pipeline.

The send is an ERROR when the target is not deployed, when the target answers with an error, or when a message has passed through 25 channel hops, which stops a routing loop. Hand-offs by Channel Writers and by a script's `routeMessage` are one count, through queues and restarts too: each hand-off gives its count to the message it makes, as `channelHops` in the source map. A queue does not retry a send refused for them, and a Resend is refused again: once the loop is gone, reprocess the message, which starts its count again (D-433, D-468). An alert that goes to a channel starts a count of its own. A message the target stored is not sent to it again, whatever this destination's queue mode, because the target would make a second message of it and deliver it again to its destinations that worked: the queue gives up on it at once. Reprocess it in the target channel instead (D-393). One the target did not store (not deployed, or its database refused it) is retried as any other failed send. So is an HL7 batch the target stored only in part, with Process Batch on: as for any source that offers a batch again, the messages before the one that was not stored are processed and delivered again (D-364).

Unless the target answers on receipt, the send waits for its whole pipeline, so a server that stops meanwhile leaves both messages open. The target records the message it made on the sending message, in the same statement that stores it, and the send removes that record once the target has answered. At the next start, a send that finds the record does not make a second message: it waits while the target channel runs that message (its crash recovery runs it again), and then reads what the target would have answered, SENT with `messageId=<n>`, or ERROR as above. For that it takes the response mode the target was last deployed with. With "After source transformer", an error of a message that went to no destination is an ERROR here, because the target does not store whether a script before its destinations or the postprocessor failed. It waits at most 5 minutes, and a target with a longer timeout on its own destination can take longer. The message is not sent again then either, because the target still has it: a destination with a queue goes back on its queue and looks again after its retry interval, which counts as an attempt, and one without a queue, or whose retries are used up, ends in an ERROR that names the target's message. Look there before you reprocess: the target usually delivers that message by itself. Each look can take the 5 minutes and holds the queue, also one that rotates. A message that nothing in the target works on any more, because its database failed or its content cannot be read, stays open and the queue waits for it: deploy the target again, or, when that does not finish it, stop the target and delete the message there, and the queue sends it again (D-506). It sends again when the target's message is gone, or not finished while the target channel is not started; when that send fails without making a message in the target, the record stays for the next attempt. A target whose storage mode keeps raw content keeps the source map of its messages too, even where that mode keeps none, so its run again routes as the first did. A target that splits batches, or whose storage mode keeps no raw content, records nothing, and the message is sent again as before. A Resend does not look for the record: it sends, unless the message is over the hop limit. Make the sending channel depend on the target (Channel Dependencies), so that the target starts first (D-403).

### CHANNEL security

No network is involved, so there is nothing to encrypt. The message stays inside the server process.

### CHANNEL as a source

| Property | Required | Notes |
|---|---|---|
| `channelId` | No | Set for you at deploy to this channel's own ID, which is what a CHANNEL destination puts in `targetChannelId`. Any stored value is replaced, and the editor has no field for it. |

### CHANNEL as a destination

| Property | Required | Notes |
|---|---|---|
| `targetChannelId` | Yes | The target channel's ID. May be a `${name}` reference filled per message, so a router can pick the channel; a variable the message lacks is an ERROR. |
| `waitForResponse` | No | `true` returns the target channel's response instead of its message ID, [marked](#answers-that-could-not-be-read-as-they-were-sent) when it is a partner's answer that could not be read as it was sent. |

### CHANNEL limits

- Same server only; there is no channel routing between servers.
- At most 25 chained channel hops per message, with those of scripts (`routeMessage`) in the same count.

## DICOM

### DICOM: what it does

The source is a DICOM storage SCP. The sender always gets a C-STORE status, also when the channel's response mode is "None": the protocol has no request without one. It accepts C-STORE associations, writes each instance to `storageDir` as `<SOPInstanceUID>_<channel>_<correlation id>_<8 hex digits>.dcm` with its dataset byte for byte as it came, and sends a message whose content is the file path, with the dataset's attributes and the AE titles in the source map. The source map is stored in every storage mode that keeps raw content, encrypted when the channel encrypts, so that a filter on a tag finds it when a message runs again after a server stop or is reprocessed. It names the patient. In `PER_ASSOCIATION` mode it sends one message per association whose content is a JSON list of file paths.

No other file ever gets the name, so a message never means the image of another one (D-547). `<channel>` is the first 8 and the last 12 characters of the channel's id, and the correlation id is that of the message made of the image, or of its association; it is in the source map as `correlationId` too. The Listener finds out by them [when an image is done with](#how-long-an-image-is-kept) (D-551). On a channel with `postAction` `NONE` the name ends in `_keep.dcm`, and nothing here ever deletes or moves that file, whatever the channel's `postAction` is later. `<SOPInstanceUID>_*.dcm` finds every copy of an image, and the time of a file says which came last. An image that is sent again is a file of its own, also for a channel that reads the folder: with `NONE` or `MOVE`, each send adds one until you remove them.

It accepts every standard storage SOP class (those under `1.2.840.10008.5.1.4.1.1`, except the protocol approval and inventory services DICOM put there, and the hanging protocol, color palette, implant template and RT delivery instruction classes DICOM put elsewhere) and C-ECHO, in implicit VR, explicit VR little and big endian, deflated, Encapsulated Uncompressed, Deflated Image Frame, RLE, and every JPEG, JPEG-LS, JPEG 2000, High-Throughput JPEG 2000, JPEG XL, MPEG and HEVC transfer syntax (D-355). It rejects JPIP, whose pixel data is only a link, and private SOP classes.

The sender is answered success only when the file is on disk and its message cannot be lost (D-353). In `PER_FILE` mode that is when the message is stored in the database: while it cannot be stored, the sender gets a C-STORE failure and the file is removed, so the sender keeps the image and can send it again. A database that answers slower than `connectionTimeoutMs` ends the association instead, which senders also take as not stored. In `PER_ASSOCIATION` mode the answered files are listed under `.galvanigraph-pending` in `storageDir` until the association's message is stored. An association that ends without a release (an abort, a dropped connection, a timeout) gives a message of the files answered until then, and the log says so; one that stored nothing gives none. After a crash, a stop or a database outage the listener makes the message when it starts, and looks again every 30 seconds. A message is made at least once: an image whose answer was lost, or whose association was being recorded at the moment of a crash, can have two.

The destination is a storage SCU. The message content must be the absolute path of a DICOM file under `FILE_CONNECTOR_ROOTS`, which it sends with C-STORE. The file's dataset is sent byte for byte, private attributes and unknown tags included (D-354): its own transfer syntax is always proposed alone, so an archive that takes it gets it. An explicit VR little endian image is put in implicit VR for an archive that takes only that, with the same elements and values. Any other image whose transfer syntax the archive does not take is an ERROR that names the transfer syntax; nothing is decompressed or transcoded. An image whose SOP Instance UID or SOP Class UID is longer than the 64 characters DICOM allows is an ERROR and is not sent, because the C-STORE command would name it by the first 64 only; no retry can help it, so its queue goes on with the next message (D-423). So is one whose UID holds any other character than digits and dots, but for the nulls and spaces that pad it at its end: the command would name it without them (D-475). The message reads SENT only when the remote AE answers that it stored the image: success (0x0000), or a warning (0xB000 to 0xBFFF, such as elements coerced or left out), which the response shows as `warning=0xB000`. Any other status, a rejected association or presentation context, an abort, and a connection closed or timed out before the answer are an ERROR that says which, and are retried as `maxRetries` and the destination's queue say (D-350). 0x0111 (duplicate SOP instance) is an ERROR too: the archive did not take this copy, and may have the image from an earlier attempt whose answer was lost, so check there before you remove the message from its queue.

### DICOM security

DICOM traffic is not encrypted: neither direction supports TLS. The source accepts every association whatever the calling and called AE titles, so anyone who can reach the port can store files. Keep DICOM on a trusted network or a VPN. A DICOM connector imported from Mirth with TLS on (Mirth's `tls` other than `notls`) refuses to deploy rather than run in plaintext; remove `tls` only if plaintext is acceptable on that network.

DICOM files stay under `FILE_CONNECTOR_ROOTS`, as [File connectors' directories](#file-security) do (D-326). The listener's `storageDir` and `moveToDirectory` are checked at deploy and again before every write and every move, after symlinks are resolved, so a directory later swapped for a link out of the roots is refused. A received image and the list of an association are checked once more when the file is open (D-564). The sending AE names each file through its SOP Instance UID, so an instance whose SOP Instance UID or SOP Class UID is not a DICOM UID (digits and dots, at most 64 characters) is refused with a C-STORE failure rather than stored. The destination checks the path in the message before it reads the file: message content comes from transformers, and without the check a script could send any DICOM file the server can read to the remote AE.

A stored file's name starts with its image's SOP Instance UID, which leads to one patient's study, so a DICOM connector's log lines, a DICOM Sender's ERROR texts and the alerts made of them hold no path of an image (D-386). A line about one file has the connector's storage directory and `file`, the first 12 hex digits of the SHA-256 of its name, and the message, association or correlation id; an ERROR text about a file that cannot be used or read has the hash. The stored message has the full path, as long as its content is kept. To find the file in its directory, or in `moveToDirectory` after a `MOVE`:

```bash
for f in *; do printf '%s  %s\n' "$(printf %s "$f" | sha256sum | cut -c1-12)" "$f"; done | grep 2b7b59d38673
```

A UID alone does not give the hash of a file that a Listener stored, because of the random part of its name. The hash has no key, so for a file that a DICOM Sender reads under a name of your own, such as `<UID>.dcm`, a UID can be checked against the log, and one that can be guessed (many scanners count up) can be found from it: keep the log as you keep other records with identifiers. What a channel's own scripts log or throw is not changed, so do not put the path or a UID in it. The names of the images themselves, in the storage directory, start with their UIDs.

### DICOM as a source

| Property | Required | Notes |
|---|---|---|
| `port` | Yes | Port to listen on. |
| `storageDir` | Yes | Directory received files are written to: an absolute path under `FILE_CONNECTOR_ROOTS`. |
| `aeTitle` | No | This listener's AE title, at most 16 characters, `GALVANIGRAPH` by default. Not checked against incoming associations. |
| `connectionTimeoutMs` | No | Connect, association and PDU timeout in milliseconds, 10000 by default. |
| `maxInstanceBytes` | No | Largest dataset of one instance, in bytes, 2000000000 (2 GB) by default. A larger one is refused with C-STORE status 0xA700 (out of resources) and nothing of it is kept; the log says so, and the other images of its association are taken. |
| `dispatchMode` | No | `PER_FILE` (default) or `PER_ASSOCIATION`. |
| `postAction` | No | `DELETE` (default), `MOVE`, `WITH_MESSAGE` or `NONE`. `WITH_MESSAGE` keeps the image as long as a message about it and then deletes it. With `NONE` it stays for good, also when its message is deleted or pruned: it is patient data that only you remove. The message holds only the file path, so `DELETE` and `MOVE` wait [until no message can still need the file](#how-long-an-image-is-kept): a DICOM Sender retrying from its queue still finds it (D-325). If a destination fails, or its queue gives up, the file stays where it is, whatever the channel's response mode tells the sender. A file that another program has open is tried again for about 1.5 seconds, [as for FILE](#file-what-it-does), and then at the next look. A change of `postAction` holds for the images that come after it and for those that still wait, but never for one that came while it was `NONE`, or while `MOVE` named `storageDir` itself. A change from `WITH_MESSAGE` to `DELETE` or `MOVE` takes every image that is done with, at the next look. From `DELETE` to `NONE` and back, an image that waited all the time goes. After `DELETE` or `MOVE` a message has no file to reprocess or resend; use `WITH_MESSAGE` to keep it for that, `NONE` if anything else reads the file, or [put the file back first](#how-long-an-image-is-kept). An image that is gone is refused before anything is sent, [where a DICOM Sender needs it](#dicom-as-a-destination). |
| `moveToDirectory` | No | Where `MOVE` puts files: an absolute path under `FILE_CONNECTOR_ROOTS`. Required when `postAction` is `MOVE`. The file keeps its name, so the name in the message's path finds it here. A file already there, such as a copy that you put there, is not replaced: the image stays in `storageDir`, as after any failed move. Without hard links, [as for FILE](#file-what-it-does), an empty file can be left. |

#### How long an image is kept

A message has only the path of its image, so with `postAction` `DELETE` or `MOVE` the image stays in `storageDir` until no message can still need it (D-551). That goes by every message with the correlation id of the image, in every channel:

- a reprocess of the message, which keeps its correlation id (D-552);
- the message that a Channel Writer or a script's `routeMessage` made of it in another channel, and so on from there.

With `WITH_MESSAGE` it stays as long as any of these messages is there. With `DELETE` and `MOVE` it is done with when each of them has ended, none waits on a queue, and every destination that failed one has since delivered that same message, by a Resend or in a later reprocess of it. A destination that filters a reprocess has not delivered what it failed before. A message that failed before it reached its destinations needs a reprocess that every destination delivers and none filters. A destination that got another message about the image has not delivered the one that failed: when a message failed in a second channel, reprocess it there, and not the one that it came from. The Listener looks after a message has ended without an error, and every 30 seconds and at each start for every image in the folder. So an image whose last delivery comes from a queue, a Resend, a reprocess or another channel, and every image of a channel that answers on receipt, goes up to 30 seconds later, or at the next start of the Listener's channel. While the database cannot be asked, every image stays.

- **A failed message keeps its image** until a Resend or a reprocess delivers it. A Resend is not enough for a message that failed in the postprocessor too: reprocess it. A reprocess that fails keeps the image as well, also at a destination that had it before.
- **Only messages that are still there count.** A failed message that was deleted or pruned keeps nothing any more, so the image goes when the other messages about it are done with. A channel that others hand images to needs a pruning age that leaves you the time to send the failed ones again.
- **When its messages are deleted,** by hand, by the pruner or [with their channel](access-control.md#what-is-not-audited), [the image goes too](#when-the-messages-of-an-image-are-deleted), but not with `NONE`.
- **An image that has no message, and whose message nobody deleted, stays** until you remove it: the server stopped before the message was stored, say. The Listener counts such images, once they are older than an hour, in a warning in the server log: `DICOM images have no message in the channel any more`, with the channel, the directory, how many were found and how many there are. Each start of the channel counts them again; with `WITH_MESSAGE` only a start does.
- **To reprocess a message whose image was deleted or moved,** put the file back in `storageDir` under the same name while the channel runs, then reprocess the message. Without the file the reprocess is refused. Move it, and leave no copy in `moveToDirectory`, or the next `MOVE` fails. The Listener leaves a file that turns up so alone until it has seen a message that needs it, or until the next start of the channel. With `DELETE`, keep a copy of your own elsewhere. So reprocess the message before the channel or the server is started again, and expect the file to stay until then when the reprocess was quick.
- **Several Listeners can share a folder.** Each touches only the images it stored itself, by the channel in the name. A file under any other name is never touched.
- **A copy of the path is not seen** when it leaves these channels: in a database, in a file that a File Writer writes, or sent to another system. Use `NONE` when anything but a DICOM Sender, a Channel Writer or `routeMessage` uses the path after the message has ended. The same goes for a script that calls `routeMessage` without `await`: the image can be gone before the other channel has the message. Hand images on from a destination, not from a postprocessor or a response transformer: a postprocessor does not run after a server stop, and a response transformer that fails leaves its destination SENT, so the image would go without it.
- **Never use an old `moveToDirectory` as `storageDir`.** The files there have the names that the Listener gave them, so it would take them for images that wait. Never let two servers with copies of one database use the same folder either.
- An image that cannot be deleted or moved stays where it is and is tried again at each look. The log names it once, and the `SOURCE_CONNECTOR` alert says how many there are. The alert also says when the folder or the database cannot be read, since the images pile up then.

#### When the messages of an image are deleted

The deletion of a message is recorded with it, and the server removes the image some minutes later, also when the channel is stopped, disabled or deleted (D-558, D-559). An image that then still waits for another channel goes up to a day after that channel is done with it:

| `postAction` | The image |
|---|---|
| `DELETE` | is deleted once the Listener's channel has no message about it, and every other channel that has one is done with it |
| `MOVE` | is moved to `moveToDirectory` under the same condition. Nothing here deletes it there |
| `WITH_MESSAGE` | is deleted once no channel has a message about it |
| `NONE` | stays |

Each removal is a `DICOM_IMAGES_REMOVED` event of the channel: how many images, deleted or moved, and the ids of their messages. It is a warning because, with `DELETE` and `MOVE`, an image that was still there may not have reached every destination. `cutOff` in it says that the server was stopped hard in the middle of an earlier removal for these messages, so more images may have gone than `images` says. With `NONE` there is no event, since nothing is removed. When the messages of a deleted channel are purged, every image that it stored until then goes, with the associations that still waited for a message.

- **A folder that is out of reach** loses nothing: the images stay and it is tried every 5 minutes. A `DICOM_IMAGES_REMOVED` event with the outcome FAILURE says so once, and an ERROR in the server log at each try. If the folder is gone for good, make an empty one at its path. An image that is not in the folder is looked for once a day, and given up after 7 days.
- **Only the folder the channel has now is looked in.** The images stay when `storageDir` is changed, when the source gets another type and is deployed, or when a deleted channel is imported again under a new id. They also stay when a purged channel is imported again under its own id before they were removed, as after a purge while the folder was out of reach; the import says so. Remove them by hand.
- **An image that you put back** to reprocess the message of another channel can be deleted when the message in the Listener's channel was deleted in the last 7 days.
- **Messages that were deleted before this version** left no record, so their images stay and are counted in the warning above.

### DICOM as a destination

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | Remote SCP host. |
| `port` | Yes | Remote SCP port. |
| `calledAETitle` | No | The remote AE title, at most 16 characters, `PACS` by default. |
| `callingAETitle` | No | This sender's AE title, at most 16 characters, `GALVANIGRAPH` by default. |
| `maxRetries` | No | Retries of a failed send, 3 by default. A refusal is retried like a lost connection. |
| `retryDelayMs` | No | Milliseconds between retries. |
| `timeoutMs` | No | Milliseconds that each wait may take: for the connection, for the association and for the answer to the image; `30000` by default. Each retry waits anew. `0` leaves the library's own: 3 minutes to connect, and 1 minute for each other wait. |

**A message whose image is gone.** Reprocess and Resend are refused, with the reason, when a switched-on DICOM Sender of the channel needs an image that is not there: it was deleted or moved after it was sent, or its folder is out of reach (D-553). Nothing is sent, not even to the channel's other destinations. A Resend asks about the path it would send. A reprocess runs the scripts anew, so it asks only about a path that is known to be right: the one the Sender took before, or the message's raw content when no script or template of the channel changes it, also for a Sender that had filtered the message. A message that failed with a path that a script got wrong can therefore be reprocessed once the script is corrected. The Sender cannot tell for a message that holds a list of paths, as one of `PER_ASSOCIATION` does, nor is a Sender asked that is behind a Channel Writer or a script. When the image goes missing later, the send fails and the ERROR text says so. A queue then tries it again at each interval, for as long as it has retries, because a network folder that is away looks the same as a deleted file. The alert of the queue names the message and the reason, but a queue alerts once until it has sent something again: if it had alerted before the image went missing, only the message shows the reason. Put the file back, or delete the message: until then it can hold up those behind it.

### DICOM limits

- No TLS in either direction, and no AE title filtering on the listener.
- Files only under `FILE_CONNECTOR_ROOTS`; with it unset, DICOM connectors refuse to deploy.
- An association waiting under `.galvanigraph-pending` belongs to its channel and its `storageDir`: point a channel back at the old directory to get the messages of what was left there. Never delete or edit the files there while the channel exists.
- The same goes for the images that wait in `storageDir`: the Listener looks only at the directory it has now, and says nothing of another. Before you change `storageDir`, let the queues run empty and see to the failed messages, or remove what is left there by hand.
- On a `PER_FILE` channel that does not store raw content, crash recovery cannot run a message again, so an image whose message was being processed when the server stopped stays in `storageDir` and has to be sent on by hand. A `PER_ASSOCIATION` one keeps its list until the message has been processed, so it makes a second message instead.
- Text in the source map is read in the character set the image names (the first, when it names several), and as Windows-1252 when it names ISO_IR 100 or none. A byte that set does not have is U+FFFD there; the file keeps it.
- The attributes in the source map are read by a library that gives numbers as numbers (a Slice Thickness of `1.50` is `1.5` there) and leaves out what it does not know. The file has everything; a script that needs the exact text has to read the file.
- An instance is refused (C-STORE status 0xC000) when its dataset does not give a SOP Class UID and SOP Instance UID, starts with file meta information, or is deflated and cannot be inflated or grows past 256 MiB. One whose SOP Class UID or SOP Instance UID is not a DICOM UID (see above) is refused with 0x0110. Beyond that the dataset is not checked: one that is cut short after its UIDs is stored and sent on as it came.
- An instance is held in memory until it is written, and takes up to about four times its size there while it is read, for each association that is sending one. Set `maxInstanceBytes` to what the server's memory allows for the number of modalities that send at once. The default is about what the DICOM Sender can still send on: Node reads no file of 2 GiB (2147483648 bytes) or more. An association has one image at a time in memory: the next one is read when the message of the one before is stored.
- The listener tells every sender that a PDU may be at most 262,144 bytes, or the sender's own maximum if that is lower. A sender that goes on for more than 1 MiB within one PDU, or in commands that are no image, has its connection closed, and the log says so.
- A port in use fails the channel's start. A stop, or a pause, lets the images whose message is being stored be answered, for up to 5 seconds, and then aborts the open associations; an image still being written is answered with a failure, and new associations are rejected as temporary congestion. A stop also waits for the deletes and moves under way, which takes about 1.5 seconds when a file is in use. A halt cuts every association off at once.
- Private SOP classes (a vendor's own, such as Siemens CSA Non-Image) are rejected.
- No limit on concurrent associations in either direction. The destination opens one association per message. `minPoolSize` and `maxPoolSize` (source) and `mode` and `maxAssociations` (destination), which earlier versions saved and never used, are dropped when a channel is validated (#154).

## EMAIL

### EMAIL: what it does

EMAIL can only receive; it cannot send messages. Use [SMTP](#smtp) to send email.

It polls a mailbox over IMAP or, with `protocol` set to `POP3`, over POP3, which can do less: see [EMAIL over POP3](#email-over-pop3). Over IMAP it reads the unread messages of a folder and sends each one as the mail server holds it, byte for byte: the raw email, headers and MIME parts and attachments included. An email that is valid UTF-8 is read as that, and any other with each byte as the character of its number (ISO-8859-1), so that none is lost. `charset` in the source map says which (`utf-8` or `latin1`). The subject, from, to and date are there too (`from` and `to` as the first address of each, or what stands in the angle brackets when that is no address, as in `Mail Delivery System <MAILER-DAEMON>`; empty when the field is missing from the first MiB of the headers, begins with a group such as `Team: a@example.com, b@example.com;`, or has a first entry that holds neither or may mean more than one; the field itself is in the content), and `attachmentCount`: how many parts the email has besides its text, or null for one of more than 1,000 parts, 1 MiB of headers or 100,000 lines that begin with two hyphens. Plain text and HTML count only with a file name or as an attachment, an image shown in the HTML counts, and an attached email counts as one. Afterwards it marks the email read, deletes it or moves it.

Over IMAP it keeps track of what it has done with IMAP keywords, which stay on the email through restarts and redeploys: `$GalvaniGraphDispatched` once the pipeline took it, so that only the marking, deleting or moving is tried again, and `$GalvaniGraphError` when its message was recorded with an error. Such an email is left in the folder and not dispatched again, by any channel that reads the folder, and each says once in the log how many there are; reprocess its message from the message browser. Remove the keyword, and mark the email unread, to have it dispatched again. A mailbox that does not accept custom keywords is reported once in the log; there, a restart or a redeploy sends an email that was left in the folder again.

`DELETE` removes an email only after this source has recorded its message since the channel was deployed, one that a filter left out included. A channel that stores no content, or removes it once a message is done, keeps no copy of it then. An email that carries `$GalvaniGraphDispatched` from before, or from another channel, stays in the folder, and the log says once how many there are. With `AUTO_AFTER_TRANSFORMER`, one stays as if recorded with an error when a destination failed, although such a failure is not reported to a sender. With `AUTO_BEFORE` it is removed as soon as its message is stored, before any destination runs, and the stored message is then the only copy. One that is not valid UTF-8 is removed like any other: every storage mode that keeps the raw content keeps the `charset` too, and the content written out in that charset is the email byte for byte (D-700). On Gmail, removing an email from a folder keeps it in All Mail unless the account is set otherwise.

Emails are read one at a time, new ones first. Only an email that is to be dispatched is downloaded: with a `subjectFilter` the source asks for the header of each email first, and one that stays in the folder unread, because the filter leaves it out, it was recorded with an error or it could not be marked, deleted or moved, is not downloaded again. One that cannot be read, because the mail server refuses it, lists it without sending it, takes more than 30 seconds over it or ends the connection, or because it is larger than 512 MB, costs only itself: it stays in the folder, unread, the log says so once with its UID (of at most 20 emails at a time), the source raises its `SOURCE_CONNECTOR` alert, and later polls try it again after all other emails. One that the server lists without sending raises the alert only at the second poll, because it may just have been removed. When an email ends the connection, those behind it wait for the next poll, and those that failed take turns. Read or remove it in the mailbox to end that.

The subject, from, to and date come from the email's own header: the first field of each name, and of the addresses the first. Only the first 1 MiB of the email is searched for them, and only the first 64 KiB of a field is read.

A stop or a pause waits for the email in hand, marks, deletes or moves it, and takes no more. A halt does not wait; the email in hand is dealt with when its message ends. A channel redeployed before that may dispatch that email again, and one that is started again polls only then. A stop, a pause and a halt each end at once an attempt of a poll to connect to the mail server again.

#### EMAIL over POP3

POP3 has one folder, and no way to mark or move an email. So a POP3 source deploys only with `postAction` set to `DELETE`, and with `folder` left at `INBOX`. It takes every email in the mailbox, read or not, that the `subjectFilter` lets through.

- **An email is removed only after this source has recorded its message**, as for `DELETE` over IMAP, and one that a filter of the channel left out is removed too. An email whose message was recorded with an error, or whose destination failed, stays on the server. So does one that the `subjectFilter` leaves out.
- **A server removes emails only when the connection ends in good order.** So each poll connects, takes the emails and disconnects, and a poll that goes on for over a minute disconnects and connects again in between. When the connection breaks before that, the next poll removes the emails without sending them again, unless the channel was redeployed or the server restarted in between.
- **What is sent again.** Only this source's memory says which emails it has sent. When the server crashes or is killed in the middle of a poll, the emails that were sent and not yet removed are sent again after the restart: those of the last minute, or of longer when one of them took longer. The same goes for a redeploy after a stop during which the mail server did not remove them; the log then has an ERROR that says so. An email that stayed because its message was recorded with an error is sent again after each restart or redeploy: reprocess its message from the message browser, and remove the email from the mailbox.
- **One channel for one mailbox.** Most servers let in one POP3 connection at a time, and a second source finds the mailbox locked, or takes emails that the first one then never sees.
- The server must give each email a lasting id (UIDL). Without that every poll fails, and the log and the `SOURCE_CONNECTOR` alert say why. An email that has the id of an earlier one is still read, because the source compares their content. A server that changes an email once it was read, by a `Status` header for example, can have it sent twice when the connection breaks.
- An email that is not valid UTF-8 is removed as well, as over IMAP. Its message has the charset in its source map, in every storage mode that keeps the message.
- One that cannot be read costs only itself, as over IMAP. The log names it by its UIDL.
- A stop or a pause waits for the email in hand, or for one that is being read, and has the server remove what was sent. A halt does not wait, but the connection still ends in good order when emails are to be removed.

### EMAIL security

`secure` is on by default and connects with TLS from the start (port 993, or 995 for POP3). With it off, usually on port 143, or 110 for POP3, the connection is upgraded with STARTTLS before the sign-in if the server offers that. If it does not, or someone on the network removes the offer, the mailbox password and the emails travel in plaintext. Turn `requireTLS` on to prevent that: the source then does not sign in without the upgrade, each poll fails, and the log and the `SOURCE_CONNECTOR` alert say why.

In both cases the server's certificate is checked, and there is no setting that turns the check off. A server whose certificate a private CA signed needs that CA in `tls.caCertId`, from the certificate store. For a self-signed certificate, store the certificate itself as a CA and pick that. The certificate must be for the `host` as you set it, or the connection fails. The CA takes the place of the public ones for this connection. At deploy the server replaces the ID with PEM and refuses to deploy if the certificate is missing.

### EMAIL as a source

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | Mail server. |
| `port` | No | 993 by default, or 995 with POP3. |
| `secure` | No | On by default: TLS from the start. |
| `requireTLS` | No | `true` to require STARTTLS when `secure` is off. Off by default. |
| `tls` | No | Holds the CA that verifies the server. |
| `tls.caCertId` | No | CA from the certificate store; the CAs that come with Node when empty. |
| `username` | Yes | Mailbox user. |
| `password` | Yes | Mailbox password. |
| `protocol` | No | `IMAP` (default) or `POP3`. |
| `folder` | No | Folder to read, `INBOX` by default. An empty folder refuses to deploy, and so does another one than `INBOX` with POP3. |
| `pollingIntervalMs` | No | Milliseconds between polls, a whole number from 1000 to 2147483647. Defaults to 60000. |
| `postAction` | No | `MARK_READ` (default), `DELETE` or `MOVE`. With POP3 only `DELETE`, which must be set. Over IMAP, `DELETE` needs a server that offers UIDPLUS, and `MOVE` one that offers MOVE or UIDPLUS, because without them a server can only remove every email in the folder that is flagged deleted, and both need UIDVALIDITY. Without it the email stays, and an error is logged at every poll, for `DELETE` until the channel is redeployed. On a server without MOVE, `MOVE` copies the email and then removes it. When the server refuses the removal, or the connection is lost before it, later polls try only the removal again; a restart or a redeploy before it succeeds, or a copy that takes over 30 seconds or whose connection is lost, makes one more copy in the target folder. |
| `moveToFolder` | No | Folder for `MOVE`. Required when `postAction` is `MOVE`. |
| `subjectFilter` | No | Only read emails whose subject contains this text, ignoring case. |

### EMAIL limits

- POP3 cannot leave an email on the server once it is sent, and signs in with `USER` and `PASS` only.
- The email is not parsed: attachments arrive as MIME parts of the raw email and are stored with it, and a script decodes what it needs (D-388). To write emails out as they came, use two destinations with a charset of their own (File), UTF-8 and ISO-8859-1, each with a filter on `charset`; the wrong one writes other bytes, or ends in an ERROR. An email that holds U+0000 is refused by a channel that stores its content without encryption; it stays unread, and the log says so at each poll. `includeAttachments`, which earlier versions saved and never used, is dropped when a channel is validated (#154).
- No OAuth sign-in; the mailbox needs a username and password.

## SMTP

### SMTP: what it does

SMTP can only send; it cannot receive messages. Use [EMAIL](#email) to read a mailbox.

It sends one email per message. The subject, body and attachment fields may use `${msg}` (the message content), `${messageId}`, `${channelId}`, `${metaDataId}` and other `${name}` message variables. The addresses may use message variables only, and a send is refused when [the message lacks one](#variables-that-decide-where-a-message-goes).

The send is SENT only when the mail server accepted every recipient. When it refused them all, nobody got the email and the send is an ERROR that is retried as any other, if the destination queues. When it refused some, the send is an ERROR that is never sent again, whatever the queue mode, because a resend would mail the recipients who got it a second time (D-398). In either case the error says how many were refused and names nobody, because it also goes to alerts and the log; the response, which is stored with the message, names the recipients accepted and refused. When it refused the sender or the email itself, the error has only the code of its answer, for the same reason, and the response has its words. When it refused some recipients and then the email itself, nobody got it: the send is an ERROR that is retried as any other, the error says how many recipients were refused and the code the server refused the email with, and the response names them beside the server's answer. To reach the refused ones, send them the message yourself, or fix the address and reprocess the message, which mails everybody again.

Commas or semicolons part the recipients in `to`, `cc` and `bcc`. One that cannot be read as an address, such as `lab at example.com`, counts as refused: the others get the email, the send is an ERROR that is never sent again, the error says how many could not be read, and the response names them as `unread`. When none can be read, or a variable leaves no recipient at all, nothing is sent and the send is an ERROR that is not retried. A place left empty between two commas names nobody and is passed over. Put a name that has a comma in it in quotes, `"Doe, Jane" <jane@example.com>`: without them `Doe` is read as a recipient of its own. A place between two commas that may hold more than one recipient, such as two addresses on a line each, or `jane@example.com Bob <bob@example.com>`, also counts as one that cannot be read, and none of it gets the email. So a name with an `@` in it needs quotes too, unless it is the address itself.

`from` must hold exactly one address, with or without a name, after its `${...}` values are filled. The name beside `<address>` may have an `@`, a comma or a semicolon in it, as in `Doe, Jane @ Lab <jane@example.com>`, but needs quotes for a colon, and for an `@` or a name such as `example.com` before the comma or semicolon. Text with an `@` after `<address>` may be a second sender, and is refused. Otherwise nothing is sent, the send is an ERROR that is not retried, and the response has the text that could not be read (D-597).

### SMTP security

`secure` connects with implicit TLS, usually on port 465. `requireTLS` makes the connection upgrade with STARTTLS, usually on port 587, and fails if the server cannot. Both are off by default, and with both off the email can travel in plaintext if the server offers no encryption. For PHI, turn one of them on.

With both off, STARTTLS is still used when the server offers it. The server's certificate is checked however TLS starts, and there is no setting that turns the check off. A server whose certificate a private CA signed needs that CA in `tls.caCertId`, from the certificate store; for a self-signed one, store the certificate itself as a CA. The certificate must be for the `host` as you set it, or the connection fails. The CA takes the place of the public ones for this connection. A missing certificate refuses to deploy.

### SMTP as a destination

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | SMTP server. |
| `port` | No | SMTP port, 1 to 65535. Defaults to 587. |
| `secure` | No | `true` for implicit TLS. Off by default. |
| `requireTLS` | No | `true` to require STARTTLS. Off by default. |
| `tls` | No | Holds the CA that verifies the server. |
| `tls.caCertId` | No | CA from the certificate store; the CAs that come with Node when empty. |
| `authUser` | No | Username; with none set, the server is used as an anonymous relay. |
| `authPass` | No | Password for `authUser`. |
| `from` | Yes | Sender, one address, with or without a name; may use `${name}`. |
| `to` | Yes | Recipients; may use `${name}`. |
| `cc` | No | Copy recipients; may use `${name}`. |
| `bcc` | No | Blind copy recipients; may use `${name}`. |
| `subject` | No | Subject; may use `${name}` variables. |
| `bodyTemplate` | No | Body, `${msg}` by default. |
| `contentType` | No | `text/plain` (default) or `text/html`. |
| `attachContent` | No | `true` also attaches the message content as a file. |
| `attachments` | No | List of `filename`, `content` and optional `mimeType`, all text; filename and content may use variables. An entry with a missing or non-text field, or another key, refuses to deploy. A row left blank in the editor is sent as an empty attachment, so remove rows you do not use. |

### SMTP limits

- Sending only.
- No OAuth sign-in; authentication is a username and password.

## FHIR

### FHIR: what it does

FHIR can only send; it cannot receive messages. There is no FHIR source.

It posts the message content as-is to a FHIR R4 server: POST to `<baseUrl>/<resourceType>`, or PUT to `<baseUrl>/<resourceType>/<id>` with the id read from the resource. The message must already be a FHIR resource in the configured format, of the type `resourceType` names: a JSON object with that `resourceType`, or an XML document whose root element has that name in the `http://hl7.org/fhir` namespace. Only the first 8 KB are read for the root element, so it must start there. Anything else is an ERROR and is not sent, and no queue sends it again, since it can never go as it is: HL7 v2 text, JSON or XML that is no FHIR resource, a resource in the other format, or a resource of another type, which a server could store under the wrong type (D-401). For a PUT that also goes for a resource without an id, and for one whose id is not up to 64 letters, digits, `-` and `.`, or is `.` or `..`, which a URL reads as a step of its path. The id is the resource's own, in XML the `id` element directly under the root, never that of a contained resource or of one in a Bundle. The error for a message that is not sent quotes neither its type nor its id (D-416); open the message to see them. Write a transformer that builds the resource first. A `resourceType` that is not a type name, such as `$process-message` or `Patient/$validate`, is an operation, and takes a resource of any type. `baseUrl` and header values may name `${name}` message variables, filled per message. A name the message lacks is left as written in a header, and [refuses the send](#variables-that-decide-where-a-message-goes) in `baseUrl`. A 2xx response is SENT. A 3xx is an ERROR naming the redirect target, with `{id}` in place of the resource's id, because redirects are not followed: following one would turn the POST into a GET with no body, and nothing would be created. Any other status is an ERROR with the status and its standard text; what the server says is in the response. The response is read as [the HTTP destination](#http-what-it-does) reads it.

### FHIR security

An `https://` base URL uses TLS with the Node trust store. There is no certificate store or client certificate support; to trust a private CA, set `NODE_EXTRA_CA_CERTS` for the server. An `http://` base URL sends PHI in plaintext.

### FHIR as a destination

| Property | Required | Notes |
|---|---|---|
| `baseUrl` | Yes | FHIR server base URL, an absolute URL without a user name, a password, a `?` or a `#`. Use the final address: a redirect is an ERROR. May use `${name}` [message variables](#variables-that-decide-where-a-message-goes). |
| `resourceType` | No | Resource type in the URL, which the message's resource must have. Defaults to `Patient`, so set it for any other resource. A value that is not a type name is an operation and takes any resource. |
| `method` | No | `POST` (create) or `PUT` (update). `PUT` needs an `id` of the resource itself, and an id outside the FHIR id rules, or `.` or `..`, is refused. |
| `authType` | No | `NONE` (default), `BASIC`, `BEARER` or `API_KEY`. Each type other than `NONE` refuses to deploy without its credentials below. |
| `authUsername` | No | Basic username. Required for `BASIC`. |
| `authPassword` | No | Basic password. Required for `BASIC`. |
| `authToken` | No | Bearer token. Required for `BEARER`. |
| `authHeaderName` | No | Header that carries the API key. Required for `API_KEY`. |
| `authApiKey` | No | API key value. Required for `API_KEY`. |
| `format` | No | `json` (default) or `xml`. |
| `timeout` | No | Milliseconds before the send is an ERROR, a whole number from 1 to 2147483647. Defaults to 30000. |
| `maxResponseBytes` | No | Largest answer in bytes, as received and once decompressed: from 1 to 268435456 (256 MiB), `52428800` (50 MiB) by default. A larger one is not stored, and the message is an ERROR. |
| `headers` | No | Extra request headers, as a name-to-value map. Text saved by the old editor is read as `Name: value` lines. Values may name `${name}` message variables. |

### FHIR limits

- No FHIR source connector.
- No HL7 v2 to FHIR mapping; the message must already be a FHIR resource.
- No client certificate (mutual TLS) support.

## KAFKA

### KAFKA: what it does

The source joins a consumer group on a topic and sends each record as a message. The source map holds `topic`, `partition`, `offset`, `key`, `headers` and `timestamp`, and `charsetError` when a UTF-8 value had invalid bytes. The destination writes each message to a topic as UTF-8.

A record the pipeline fails to store is not committed and is read again. After `maxStoreAttempts` failures in a row on the same record, the source stops the channel, records an ERROR `CHANNEL_STOPPED` event and fires a `SOURCE_CONNECTOR` alert. The record stays uncommitted: fix the cause and start the channel, and it reads that record first.

A stop or a pause waits for the record in hand, however long it takes, commits it and reads no more. A halt does not wait: the record in hand is committed when its message has ended, so one that was recorded is not read again. One that the halt ended with an error is committed only when the channel keeps its content, so that it can be reprocessed. A start, or an undeploy, within that time waits for it for up to 10 seconds; after that the record is not committed and is read again.

Delivery is at least once: a record's offset is committed only after the pipeline has stored it, so a crash between storing and committing delivers that record twice, which you can recognise by the same `topic`, `partition` and `offset` in the source map (D-266 in [DECISIONS.md](../progress/DECISIONS.md)). The destination reports SENT only when every in-sync replica has the record (acks=all). Topics are the broker administrator's; the connector checks they exist and never creates them.

### KAFKA security

Set `useTls` to connect over TLS. The broker's certificate is verified against `tls.caCertId` or the system trust store, and `tls.clientCertId` adds a client certificate. At deploy the server replaces the IDs with PEM and refuses to deploy if one is missing or a client certificate has no private key. SASL sends its password inside that connection, so use SASL with `useTls`.

Each broker is given its host name in the handshake (SNI). If one name in `brokers` ends in a dot, or has an underscore or another character that host names cannot have, no broker is given a name, because a Java broker refuses such a name. The certificate is still checked against the host.

### KAFKA as a source

| Property | Required | Notes |
|---|---|---|
| `brokers` | Yes | `host:port` pairs, comma separated. |
| `clientId` | No | Client ID sent to the broker. |
| `useTls` | No | `true` connects over TLS. |
| `tls.caCertId` | No | CA that verifies the broker; the system trust store when empty. |
| `tls.clientCertId` | No | Client certificate with a private key, for mutual TLS. |
| `tls.rejectUnauthorized` | No | Verification is on unless this is `false`. |
| `saslMechanism` | No | `NONE`, `PLAIN`, `SCRAM-SHA-256` or `SCRAM-SHA-512`. Anything but `NONE` needs `saslUsername`. |
| `saslUsername` | No | SASL user. |
| `saslPassword` | No | SASL password. |
| `topic` | Yes | Topic to read. |
| `groupId` | Yes | Consumer group. |
| `startFrom` | No | `EARLIEST` (default) or `LATEST`: where a group with no committed offset starts. The default reads the whole topic the first time a new group connects. |
| `charset` | No | How the record value becomes message text: `utf-8` (default), `latin1` (ISO-8859-1), `windows-1252`, or `base64` to keep a binary payload intact. In `utf-8` mode invalid bytes are replaced with U+FFFD, the message is flagged with `charsetError` in the source map, and a warning is logged. The key and header values are always read as UTF-8. |
| `maxStoreAttempts` | No | Failures in a row to store the same record before the source stops the channel, 1 to 1000, 5 by default. A record that cannot be converted counts as a failure. |

### KAFKA as a destination

| Property | Required | Notes |
|---|---|---|
| `brokers` | Yes | `host:port` pairs, comma separated. |
| `clientId` | No | Client ID sent to the broker. |
| `useTls` | No | `true` connects over TLS. |
| `tls.caCertId` | No | CA that verifies the broker. |
| `tls.clientCertId` | No | Client certificate with a private key. |
| `tls.rejectUnauthorized` | No | Verification is on unless this is `false`. |
| `saslMechanism` | No | `NONE`, `PLAIN`, `SCRAM-SHA-256` or `SCRAM-SHA-512`. |
| `saslUsername` | No | SASL user. |
| `saslPassword` | No | SASL password. |
| `topic` | Yes | Topic per message; may use `${name}`. A variable the message lacks is an error. |
| `messageKey` | No | Record key per message; may use `${name}`. Empty sends no key. |
| `headers` | No | Record headers; values may use `${name}`. |

### KAFKA limits

- The destination writes the value, key and headers as UTF-8 only; it has no `charset` setting.
- The source reads keys and header values as UTF-8 whatever `charset` says.
- Over TLS, a broker that advertises a name with an underscore or a dot at its end refuses the connection (`alert illegal parameter`) unless `brokers` has such a name too. Add the advertised `host:port` to `brokers`.
- TLS has been tried by hand against a real Kafka broker, for the destination only; no automated test does it. The `maxStoreAttempts` stop has not been tested against one ([#151](https://github.com/MichaelLeeHobbs/mirthless/issues/151)).

## AMQP

### AMQP: what it does

The source consumes an existing queue on an AMQP 0-9-1 broker such as RabbitMQ and sends each delivery as a message. The source map holds `queue`, `exchange`, `routingKey`, `redelivered` and `headers`, `messageId` and `contentType` when the message has them, and `charsetError` when a UTF-8 body had invalid bytes. A header that is a table or an array becomes JSON text, however deeply it is nested. The destination publishes each message to an existing exchange as a persistent message, encoded as UTF-8.

A message the pipeline fails to store goes back to the queue. After `maxStoreAttempts` failures to store the same message, the source stops the channel, records an ERROR `CHANNEL_STOPPED` event and fires a `SOURCE_CONNECTOR` alert. The message is neither acked nor dead-lettered; it stays on the queue for when the channel is started again. Failures are counted per AMQP `messageId`. A message without one is counted as failures in a row, which assumes it comes straight back before the messages behind it: true for a classic queue with prefetch 1, not promised by a quorum queue, so set a `messageId` on messages sent to a quorum queue.

A stop or a pause waits for the message in hand, however long it takes, acknowledges it and takes no more. A halt does not wait: the connection is kept for the message in hand until it has ended, and it is acked then, so one that was recorded is not delivered again. One that the halt ended with an error goes back to the queue unless the channel keeps its content; then it is rejected as any other stored with an ERROR status. A channel started again meanwhile takes the messages behind it.

The broker's `x-delivery-count` is not used, because RabbitMQ 4.x does not raise it for the requeue this source returns a message with. RabbitMQ does raise it when a connection closes with the message unacknowledged, which happens each time this cap stops the channel. A quorum queue drops the message, or dead-letters it if it has a dead-letter exchange, once that count passes its delivery limit (20 by default from RabbitMQ 4.0). On RabbitMQ 3.x a requeue counts too, so keep `maxStoreAttempts` below the queue's delivery limit, or the broker removes the message first.

Delivery is at least once: a message is acked only after the pipeline has stored it, so a crash or lost connection between storing and acking delivers it again with `redelivered: true` in the source map, and the destination sends a stable `messageId` (`channelId:messageId:metaDataId`) that partners can deduplicate on (D-266 in [DECISIONS.md](../progress/DECISIONS.md)). The destination reports SENT only when the broker confirms the message, and a message no queue would receive is an ERROR rather than a silent drop. A publish the broker refuses by closing the channel, such as one to an exchange that does not exist, is an ERROR with the broker's reason (`NOT_FOUND - no exchange 'hl7' in vhost '/'`). A message stored with an ERROR status is rejected without requeue, which sends it to the queue's dead-letter exchange if one is set. The connector never declares queues or exchanges.

### AMQP security

Set `useTls` to connect with AMQPS. The broker's certificate is verified against `tls.caCertId` or the system trust store, and has to be for the `host` as you give it, a name or an IP address. A host name is sent in the handshake (SNI), without a dot at its end. An address is not, nor a name with an underscore or another character that host names cannot have. `tls.clientCertId` adds a client certificate. At deploy the server replaces the IDs with PEM and refuses to deploy if one is missing or a client certificate has no private key. Without `useTls` the broker password and the PHI travel in plaintext. Turning on `useTls` does not change the port, which defaults to 5672; AMQPS brokers usually listen on 5671, so set `port` too.

### AMQP as a source

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | Broker host. |
| `port` | No | Broker port. |
| `vhost` | No | Virtual host, `/` by default. |
| `username` | No | Broker user. |
| `password` | No | Broker password. |
| `useTls` | No | `true` connects with AMQPS. |
| `tls.caCertId` | No | CA that verifies the broker; the system trust store when empty. |
| `tls.clientCertId` | No | Client certificate with a private key, for mutual TLS. |
| `tls.rejectUnauthorized` | No | Verification is on unless this is `false`. |
| `queue` | Yes | Existing queue to consume. |
| `charset` | No | How the body becomes message text: `utf-8` (default), `latin1`, `windows-1252` or `base64`, as for the Kafka source. A message that cannot be converted goes back to the queue and counts toward `maxStoreAttempts`. |
| `maxStoreAttempts` | No | Failures to store the same message before the source stops the channel, 1 to 1000, 5 by default. See what it does. |

### AMQP as a destination

| Property | Required | Notes |
|---|---|---|
| `host` | Yes | Broker host. |
| `port` | No | Broker port. |
| `vhost` | No | Virtual host. |
| `username` | No | Broker user. |
| `password` | No | Broker password. |
| `useTls` | No | `true` connects with AMQPS. |
| `tls.caCertId` | No | CA that verifies the broker. |
| `tls.clientCertId` | No | Client certificate with a private key. |
| `tls.rejectUnauthorized` | No | Verification is on unless this is `false`. |
| `exchange` | No | Existing exchange. Empty is the default exchange, where the routing key is the queue name. |
| `routingKey` | No | Routing key per message; may use `${name}`. A variable the message lacks is an error. With the default exchange, set it to the target queue's name, or every send is an ERROR. |
| `headers` | No | Message headers; values may use `${name}`. |
| `contentType` | No | Content type property of the message. |

### AMQP limits

- The destination writes the body as UTF-8 only; it has no `charset` setting.
- On a quorum queue, a message without a `messageId` may not be counted correctly toward `maxStoreAttempts`.
- AMQP 0-9-1 only; no AMQP 1.0 brokers.
