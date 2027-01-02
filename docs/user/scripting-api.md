# Transformer Scripting API

Filters and transformers are JavaScript (or TypeScript, compiled before execution) that
run inside a sandbox for each message. This reference documents the surface **actually
exposed** to your scripts, sourced from `packages/engine/src/sandbox/sandbox-executor.ts`,
`sandbox-context.ts`, and `bridge-functions.ts`.

> **Execution model.** Scripts run in a `node:vm`-based sandbox, in processes of their own beside the server.
> Your code is wrapped in a `'use strict'` IIFE and executed with a timeout. The value you
> `return` becomes the script result (a filter returns a boolean; a transformer typically
> mutates `msg`/`tmp` and the maps).
>
> A script that loops, uses too much memory or crashes costs its own message and leaves the other channels alone:
>
> - One that reaches the channel's script timeout fails, and its message is an ERROR. One that does not stop then is ended 5 seconds later.
> - One that uses more memory than the server allows for scripts is ended, and its message is an ERROR. Unless `SCRIPT_MEMORY_LIMIT_MB` is set, the limit is a quarter of the server's memory, between 256 and 1,024 MB.
> - What a script leaves in its message, its maps and what it returns may take 256 MB of the server's memory together: about 130 million characters of text, or 5 million small values in lists. A server with less than 3 GB of memory for its own data allows less, and the error says how much. A script may wait for 10,000 calls at once (`dbQuery`, `httpFetch` and the like), which may take as much together.
> - A script that was ended may have sent something before, so no queue tries its message again. Look at what it did, then reprocess the message yourself.
>
> Channel scripts are isolated on a best-effort basis. The sandbox blocks accidental and casual access to the host, but it is not a security boundary. Treat anyone who can create or edit a channel, code template or global script as able to run code on the GalvaniGraph server.
>
> If you are coming from Mirth Connect or OIE: there, Rhino scripts have full Java access by design (`java.lang.Runtime.getRuntime().exec(...)` works). Here a script has no `require`, `process` or file system and reaches the network and databases only through the functions on this page. That is an improvement, not a guarantee. See [SECURITY.md](../../SECURITY.md).

### What a script does not have

The standard JavaScript objects are there, except these, which the sandbox leaves out because code reached through them can escape it or run past the script's time limit (D-339):

| Not available | What happens | Use instead |
|---|---|---|
| `console` | `console is not defined` | `logger` |
| `Proxy`, `WebAssembly`, `FinalizationRegistry` | `... is not defined` | |
| `import()` | The script does not deploy: `Scripts can't load modules: import() is not available` | A [code template](#code-templates) |
| `eval`, `new Function` and the other function constructors | `EvalError` | |
| `error.stack` | `undefined` | `error.message` and `error.name` |
| `Error.stackTraceLimit` | Setting it throws a `TypeError` | |

The type check does not know about these, so a script that uses one deploys (all but `import()`) and fails when it reaches it.

The `then`, `catch` and `finally` of a promise subclass give a plain promise, not one of the subclass. They set the promise's own `constructor` to `Promise`, so they throw a `TypeError` on a frozen promise.

The word `import` in a script shows up as `i\u006dport` where a script reads source text: `regex.source`, a function's `toString()`, and the raw strings of a tag function of its own. `String.raw` gives it back unchanged.

`notConverted(mirth, why)` is in the drafts that the import makes of Mirth's scripts, for each piece that you have to write. It throws, and a script with one does not deploy. See [Scripts from Mirth](mirth-scripts.md).

### What a script returns

- **Filter.** Return `true` to accept the message. Anything else rejects it: `false`,
  nothing, a string, a number. In a channel built from filter rules, a rule that returns
  something other than `true` or `false` (most often a rule with no `return`) stops the
  message with an error that names the rule, so a typo cannot let messages through or
  drop them unseen.
- **Transformer, preprocessor, response transformer.** Change `msg` in place, or `tmp` in a
  transformer with an [outbound template](#outbound-templates), which sends `tmp` and not `msg`;
  no `return` is needed. If you do return a string or an object, it replaces the message.
  `return true`, `return false` and a bare `return` send it as the script left it. Transformer
  steps share one scope, so a `return` in one step skips the steps after it.
- **Preprocessor.** It also runs on a message that its inbound data type cannot read, and may
  repair it: `msg` is then text, and what you return is checked again. A message that is still
  not valid after the global and the channel preprocessor ends in ERROR. In TypeScript `msg` has
  its data type's type there too, so repair the message from `rawData` (the text as received), or
  from `String(msg)` to keep what a global preprocessor changed. An HL7 batch is split before
  that, so a preprocessor cannot repair the batch itself.
- **Results are data.** What a script returns, and what it puts in a map, is carried out of
  the sandbox as JSON. A value JSON cannot hold (a circular structure, a BigInt) is a script
  error. Functions are dropped and a `Date` becomes its ISO string. An HL7 message object
  put in a map is stored as its HL7 text. In a map, `NaN`, `Infinity`, `-Infinity` and a date
  that is not valid become the text of their name (`NaN`, `Invalid Date`), at any depth: see
  [Maps](#maps). In a message or another value that a script returns they are null, as
  `JSON.stringify` makes them, and a warning in the [script log](#logging) names the first place,
  such as `msg.dose is NaN`.

### Rule Builder rules

A Rule Builder rule compares one field of the message with values, without a script. The field is a path: `PV1.2.1` in HL7, `patient.id` in JSON. In HL7 v2 an empty field counts as missing, the spaces around the text are left out, a component is read whole, with its subcomponents (`PID.3.4` of `123^^^HOSP&1.2&ISO` is `HOSP&1.2&ISO`, and `PID.3.4.1` is `HOSP`), and a field that repeats, with no number, gives the first that has a value, as the source field of a [Mapper step](#mapper-steps) does. To ask about every result of a message, write a script rule: `return msg.segments('OBX').some((obx) => obx.get('OBX.3.1') === 'GLU');`

A rule imported from Mirth is a script when its field can have several values, because Mirth compares the XML of all of them ([Mirth compatibility](capabilities.md)).

### Mapper steps

A Mapper step puts one field of the message in a map without a script, for a template such as `${mrn}` or a later script to use.

| Field | What it does |
|---|---|
| Source field | The path of the field: `PID.5.1` or `OBX[2].5.1` in HL7, `patient.id` in JSON, `order.id` or `order.@_code` in XML with the root element first, or `*.id` for any root, `0.column1` in Delimited. Segments and repetitions in HL7 count from 1; rows, JSON lists and XML elements (`*.item.1.id`) from 0. An HL7 or XML field that repeats, with no number, gives the first that has a value. `OBX.5[2].1`, with no number for the segment, is the second value of OBX-5 in the message, in whichever OBX it is. An HL7 component is read whole, with its subcomponents. Without a source field the value is always the default. |
| Default value | The value when the field is empty or missing. |
| Variable, Save in | The name, and the map: channel, connector, global channel, global or response. |
| Replacements | Regular expressions and the text that replaces each of their matches, run in order. They change the default value too. |

The spaces around a field's text are left out, except in JSON and in an XML attribute. A JSON number or list stays what it is, and replacements change only text. An XML element that has other elements in it where the path ends has no text, and fails the message. A step without a variable, with a path the data type does not have, or on a message without fields (Raw) does not deploy.

### Message Builder steps

A Message Builder step puts a value in one field of the message that goes out, without a script. Its source field, default value and replacements are those of a [Mapper step](#mapper-steps). The target field is a path of the same form, in the message made from the [outbound template](#outbound-templates) when the transformer has one, and in the message that came in when it has none.

| The target | What happens |
|---|---|
| A segment, field or XML element that is not there | It is made, but not the root of an XML message. In JSON the object or list around the field must be there, and in X12 the segment, or the message fails. |
| A segment, field or XML element that repeats, where the path goes on below it without a number | The message fails, because the step does not say which one. Write `OBX[2].5.1`, or `*.item.1.id` in XML, or use a script to set each. |
| A field or XML element that repeats, at the end of the path | One value takes the place of all of them. An XML element also loses its attributes; with its number, as in `order.id.0`, it keeps them. |
| A name on a JSON list | The message fails, because the value would not be in what is sent. |
| A segment with a number the message does not have, or an XML element or row with one | The message fails. In HL7, `PID.3[3]` adds the third repetition when there are two. |

A step that cannot set its field fails the message. It never leaves the field out without saying so. A JSON number or list stays what it is in a JSON target, and is text in all others. A step without a target field, with a path the data type does not have, for `MSH.1` or `MSH.2`, or for a message without fields (Raw) does not deploy.

### How a changed message is written back

- **Delimited** rows keep their columns in the order they were read, and columns you add come
  after them. A row you build yourself is written in the order of its keys, and one you give
  as an array in the order of its values. JavaScript lists keys that are whole numbers (`2`)
  before all others, smallest first, whenever you add them, so `row[0] = 'x'` puts a value
  first. A row that has a column named by a whole number, and whose columns are then not in
  the order of the channel's names, is written in that order, with your other keys after
  it. To choose another order for such a row, give it as an array.
- **XML** keeps the original document's element order, comments, CDATA sections,
  processing instructions and whitespace. Elements you add are appended to their parent; elements you remove are
  dropped. Values are always text, never converted to numbers.
- **XML references** reach your script as their characters: `Jos&#233;`, `Jos&#xE9;` and
  `José` are all `José`, and `&amp;` is `&`. Text and attributes you leave alone go out as
  they were written, `&#233;` included. Those you change are written as characters, with
  `&amp;`, `&lt;`, `&gt;`, `&quot;` and `&apos;` where XML needs them, so give the text
  itself and not a reference: `&#233;` in your text is sent as those six characters. A
  message with a reference to a character that XML does not allow, such as `&#0;` or
  `&#1;`, cannot be read and is stored as ERROR, as in Mirth. White space between two
  elements (`<b>5</b> <i>mg</i>`, `&#32;` too) is kept but not shown to your script.
- **XML with a DOCTYPE** is read, but an entity that the DOCTYPE declares is never
  expanded: a message that uses one is stored as ERROR. Your script does not see the
  DOCTYPE, and a message it changes keeps it. It is left out when your script replaces the
  root element with one of another name, because it describes the old one. A message whose
  DOCTYPE is not before the root element, or does not end clearly, or that has more after a
  closing tag without an opening one, passes unchanged, and is an ERROR when your script
  changes it.
- **XML element names** `constructor`, `prototype` and `__proto__` are not supported: a
  message with an element of that name is stored as ERROR. Attributes may have them.
- **JSON** numbers you leave alone are written exactly as they arrived (`1.50` stays `1.50`).
  A number a double cannot hold exactly, such as an integer above 2^53, reaches your script
  as a string so no digit is lost, and goes back out as a number if you leave it at the same
  place. If you move or copy it to another key it is written as a string.
- A script that changes nothing passes the original bytes through.
>
> Design doc `docs/design/04` describes the original `isolated-vm` plan and says so at the
> top. The engine uses `node:vm`. Treat this page as current.

## Message data

| Global | Type | Description |
|---|---|---|
| `msg` | object/string | The inbound message. HL7v2 is auto-parsed to an HL7 message object (see below); otherwise the parsed/raw value. Mutations persist to later stages. |
| `tmp` | object/string | In a filter or transformer with an [outbound template](#outbound-templates), the message made from it. Everywhere else it is `msg`. |
| `rawData` | string | The original raw content string. |

A channel whose response mode is `POSTPROCESSOR` answers the sender with whatever the postprocessor returns: a string as it is, a parsed HL7 or X12 message (`msg`, or one from `parseHL7`) as its text, any other object as JSON. When it returns nothing, the source connector falls back to its own acknowledgement. For an HTTP source any script can also choose [the status and the headers of the answer](connector-reference.md#a-status-and-headers-of-your-own).

### Outbound templates

A source or destination transformer that builds another message, instead of changing the one it got, has an **Outbound Template**: the text of the message to make, and its **Outbound Data Type**. For each message `tmp` starts as that template, parsed in that data type, and the steps fill it from `msg`:

```js
tmp.set('MSH.10', msg.get('MSH.10'));
tmp.set('PID.3', msg.getRaw('PID.3'));
```

- What goes out is `tmp` as the steps leave it, also when no step touches it or there is no step at all, and also after a `return` without a value. Returning a string or an object replaces it. Changes to `msg` do not go out.
- It is written in the outbound data type, so an HL7 template gets `\r` between its segments.
- What a source transformer makes is what every destination gets as `msg`, in the outbound data type, and the postprocessor too. What a destination transformer makes is what that destination sends. A response transformer reads the answer in the channel's inbound data type, as without a template.
- A filter sees `tmp` too, but the transformer starts from the template again.
- A template that is not valid in its data type stops the channel from deploying, with the reason. A Raw, FHIR or DICOM template is text and is not checked. That of a disabled destination is not either, until it is enabled.

Without a template, or with a blank one, `tmp` is `msg`, the changed `msg` goes out in the type it came in, and the outbound data type is not used: GalvaniGraph does not convert a message to another type by itself.

### When a response transformer runs

It runs on the answer to every delivery: a direct one, one from the destination's queue (Resend too), and one by crash recovery. Its message is delivered by then, so an error in it leaves the destination SENT, keeps the reason with the message and raises an alert. The message browser shows what it made of the answer under **Transformed Response**, and the partner's own answer under **Response**; a storage mode that keeps no responses keeps neither. When a message is sent again, what it shows of an earlier answer goes once a new one is stored. That goes for a refusal too, also one that the queue tries again: **Response** shows the partner's latest answer. A refusal without content leaves no **Response**. When nothing was sent, or no answer came, **Response** still shows the earlier answer, and the reason is under **Error**. A Database, SFTP, Kafka, SMTP or AMQP destination takes only a clear refusal of this message for an answer: a statement that breaks a constraint or names a missing table, a file that the server does not let be written or renamed, a record that is too large or not valid, an email that the mail server refuses for good, a message that the broker returns or does not take. Any other failure of theirs, such as a refused login, a missing topic or exchange, or a server that is busy or shutting down, leaves the earlier answer.

A delivery after the message was routed gives it `channelMap`, `connectorMap` and `responseMap` as they were when the message was routed, with what the script of a JavaScript destination changed in them, never values read again. Such a delivery differs in three ways:

- `sourceMap` is as it was stored: a date in it is text.
- What the script puts in those three maps is gone when it ends: the later destinations and the postprocessor have run, or do not run after a server stop. `globalChannelMap` and `globalMap` keep what it puts there.
- A script that began to use the maps after a message was routed fails for that message, and the reason names the maps it uses.

## Maps

All maps are plain objects. What a script that ends without an error did to the read/write
maps is carried to later pipeline stages.

A counter in `globalChannelMap` or `globalMap`, such as `$gc('n', ($gc('n') || 0) + 1)`, counts every message, also of messages that run at the same time: scripts that name the same map take turns, each from its start to its end. A script that makes a call (`httpFetch`, `dbQuery`, `routeMessage`, `getResource`, a collection) can lose counts, wherever in the script it counts and whether it waits for the call or not: its turn ends with the first call, but its changes are written back when it ends. So count in another script, one that makes no call. The same goes for a script that computes for more than a second and names `globalMap`, which other channels wait for too.

The script of a JavaScript destination has the maps of its message as the destination's
transformer left them. What it changes in them goes to the destination's own response
transformer, and what it changes in `channelMap` and `responseMap` also to the destinations that
wait for it and to the postprocessor. That is for a direct send. After a send from the queue or
by crash recovery only the response transformer gets the changes: the other two have run without
them, or do not run after a server stop. Each retry starts with the maps as they were when the
message was routed, and those are the maps that the message browser shows.

Destinations that do not wait for each other run at the same time, so, as in Mirth, each starts
with the channel and response maps as the source left them and does not see what another puts
there or takes away. A destination that waits for the previous one gets that one's changes. The
postprocessor gets the changes of all; where two changed the same entry, the destination further
down the list decides.

- **To take a value away**, delete it (`delete channelMap.x`) or set it to `undefined`
  (`$c('x', undefined)`). It is then gone for every later script and destination, also from
  the queue and after a restart. `null` is different: the entry stays, and its value is null.
  Only that map changes: `$('x')` and a destination's `${x}` still find an `x` in another map.
- **`NaN`, `Infinity` and a date that is not valid** are text for the next script and in what
  a destination sends: `parseFloat('')` in a map is sent as `NaN`, not as an empty value or as
  NULL. `isNaN($c('dose'))` still works, but `Number.isNaN($c('dose'))` is false for a text, and
  `$c('dose') || 0` gives `'NaN'`. Check a number before you put it in a map.

| Global | Access | Scope |
|---|---|---|
| `sourceMap` | read-only (frozen) | Changing an entry or replacing the map throws, `$s(key, value)` too; put a value of your own in `channelMap`. (A change inside an object that an entry holds does not throw, and is gone when the script ends.) Set by the source connector for this message; [an HTTP source](connector-reference.md#http-what-it-does) has the method, path, headers and query parameters there. For one that a script of another channel sent with `routeMessage`, it is `{ connectorType: 'SCRIPT', channelHops }`, whatever the source of this channel is (but always empty in the script of a JavaScript destination); `channelHops` is how many times the message has gone from channel to channel. |
| `channelMap` | read/write | Per message: from the source to every destination and the postprocessor. |
| `connectorMap` | read/write | Per-destination scope. |
| `responseMap` | read/write | Response values (available in the postprocessor). A destination that delivered has an entry under its name, `{ status, content }`, with `charsetError` when [bytes of the answer could not be read](connector-reference.md#answers-that-could-not-be-read-as-they-were-sent), and with `statusCode` and `headers` for [an answer over HTTP](connector-reference.md#the-status-and-headers-of-an-answer). |
| `globalChannelMap` | read/write | Per-channel, persists across messages within a deployment. |
| `globalMap` | read/write | Global across all channels; flushed to the database. |
| `configMap` | read-only (frozen) | Configuration values loaded at deploy time. Writing throws (strict mode). |

### Map shortcut functions

| Function | Behavior |
|---|---|
| `$(key)` | Looks up `key` across maps in order: `responseMap`, `connectorMap`, `channelMap`, `globalChannelMap`, `globalMap`, `configMap`, `sourceMap`. Returns the first defined value. |
| `$c(key)` / `$c(key, value)` | Get / set a `channelMap` entry. |
| `$co(key)` / `$co(key, value)` | Get / set a `connectorMap` entry. |
| `$r(key)` / `$r(key, value)` | Get / set a `responseMap` entry. |
| `$g(key)` / `$g(key, value)` | Get / set a `globalMap` entry. |
| `$gc(key)` / `$gc(key, value)` | Get / set a `globalChannelMap` entry. |
| `$s(key)` | Get a `sourceMap` entry. |
| `$cfg(key)` | Get a `configMap` entry. |

These match Mirth Connect's shortcuts, so ported scripts read the same maps. Before
2026-10, `$gc` read `configMap`; scripts written against that must use `$cfg`.

## Choosing destinations

A source filter or a source transformer chooses with `destinationSet` which destinations get the message. At first it holds every destination of the channel that is switched on.

| Function | Behavior |
|---|---|
| `destinationSet.removeAll()` | Sends to no destination. |
| `destinationSet.remove(target)` | Takes these destinations out. |
| `destinationSet.removeAllExcept(target)` | Keeps only these destinations. An empty list keeps none. |
| `destinationSet.add(target)` | Puts destinations back that were taken out. |
| `destinationSet.contains(target)` | Whether the message still goes to all of these destinations. False for one that the channel does not have or that is switched off. |
| `destinationSet.getConnectorNames()` | The names of the destinations that the message still goes to. |

A target is the name of a destination, its number (`1` for `#1` in the channel editor), or a list of either. A name has to match exactly.

A message that goes to no destination is delivered nowhere and counts as done, so the calls that change the set tell you of a wrong target (D-549):

- **A target without a value** (`undefined`, `null`, `NaN` or an infinite number, also in a list) is a script error in `remove`, `removeAllExcept` and `add`: `destinationSet.removeAllExcept: the target is undefined, which names no destination`. It is mostly a lookup that found nothing.
- **`removeAllExcept` with only targets that the channel does not have** is a script error that names them and the destinations the channel has. The message ends in ERROR, and an alert can tell you.
- **Any other target that the channel does not have** is ignored, with a warning in the [script log](#logging).

A destination that is switched off is no wrong target. Naming it gives no error and no warning, and nothing is sent to it, so `removeAllExcept` with only that one sends to no destination.

An error or a warning quotes up to 100 characters of each target. An error is also in the alert, so do not route by something that identifies a patient.

When a target comes from the message and may be unknown, say what happens then:

```js
const path = String($s('contextPath'));
if (destinationSet.contains(path)) {
  destinationSet.removeAllExcept(path);
} else {
  destinationSet.removeAll(); // no destination handles this path
}
```

Mirth Connect has no error or warning for any of these. There, `removeAllExcept` with one name that the channel does not have takes out nothing, so the message goes to **every** destination, and with a list of such names, or a number, it goes to none.

## Logging

`logger` is available to every script. The message browser shows what a script wrote on the message it ran for, on the connector it ran for, under **Script Log**: the script, and the time, level and text of each line. A run keeps its first 200 lines. A line keeps its first 10,000 characters, or its first 100 once the lines before it hold 100,000. A connector keeps its first 5 runs and its last 15, or as many of those as 1,000,000 characters have room for. What was left out is said. It is content of the message: the same people may read it, it is encrypted, pruned and removed with the rest, and a channel whose storage mode keeps no content keeps none of it. The text search of the message browser does not look in it. A script that fails or runs out of time keeps what it wrote before.

An administrator can have it written to the server log too, each line with the script, channel, message and destination before it, and at most 1,000 characters of what is kept (Settings, **Server log**). `LOG_LEVEL` applies: `logger.debug` shows only at `debug`. That is off unless turned on: the text is yours, and what you log of a message is PHI in the log. Deploy, undeploy and JavaScript source scripts run for no message, so theirs shows only there.

```js
logger.info('message');
logger.warn('message');
logger.error('message');
logger.debug('message');
```

## HL7 helpers

### `parseHL7(raw)`
Parses an HL7v2 string into an HL7 message object. If passed an already-parsed HL7
object (e.g. `msg` on an HL7 channel), it is returned as-is.

The returned object exposes:

| Member | Description |
|---|---|
| `get(path)` | Read the first value at a path, e.g. `msg.get('PID.3.1')`. A path that stops above a single value returns the first value below it: `get('PID.5')` on `DOE^JOHN` is `DOE` and `get('MSH.9')` is the message code. Use `get('MSH.9.2')` for the trigger event. |
| `find(path)` | Read the first value that is not blank among the segments and repetitions the path does not number, as it is encoded: `find('OBX.5.1')` goes on to the second OBX when the first has no result, where `get('OBX.5.1')` reads only the first. A component comes whole, with its subcomponents: `H&P`. A repetition with a number, of a segment without one, is counted over all the segments: `find('OBX.5[2].1')` is in the second OBX when the first has one value. Returns `undefined` when there is none. |
| `getRaw(path)` | Read everything at a path as it is encoded: `getRaw('PID.5')` is `DOE^JOHN`, `getRaw('PID.3')` includes every repetition (`1^^^MRN~2^^^SSN`), `getRaw('PID.3[2]')` is one repetition. |
| `getText(path)` | Like `get`, but decodes HL7 escape sequences: `Smith \T\ Sons` is returned as `Smith & Sons`, and the line break `\.br\` as a line feed. Use it to read free text. `get` returns the value as it is encoded in the message. |
| `set(path, value)` | Replace whatever the path names: `set('PID.5', 'SMITH^ANNA')` replaces the whole field with every repetition and component, `set('PID.3[2]', ...)` one repetition, `set('PID.5.2', ...)` one component. Nothing that was there before is left behind, and `set('PID.5', '')` empties the field. `^`, `~` and `&` in the value are kept, so a composite can be set in one call (`msg.set('OBX.3', 'CODE^Text')`). A `|` or a line break is always encoded so it cannot add fields or segments. |
| `setText(path, value)` | Store free text: every delimiter in the value is encoded, so it stays one value whatever it contains. |
| `isNull(path)` | Whether everything at the path is the explicit null `""`. In HL7 that says "delete what you have", where an empty field says "no change". `get` and `find` give `""` for it, the two quotes. |
| `setNull(path)` | Write the explicit null, in place of everything at the path: `msg.setNull('PID.13')`. |
| `delete(path)` | Remove a field. |
| `toString()` | Serialize back to an HL7 string. |
| `messageType` | Message type (read-only). Follows edits to `MSH.9`. |
| `messageControlId` | MSH-10 control ID (read-only). Follows edits to `MSH.10`. |
| `getSegmentCount(name)` | Number of segments with the given name. |
| `getRepetitionCount(path)` | Number of repetitions of a field, over every segment the path does not number: `getRepetitionCount('PID.3')`, `getRepetitionCount('OBX[2].5')`. An empty field has one, a field past the end of its segment none. |
| `getSegmentString(name, index?)` | Raw string of the Nth segment (default first). |
| `segments(name?)`, `groups(start, { until }?)`, `repetitions(field)`, `insertSegment(segment, place?)` | The segments, groups of segments and repetitions as objects to go through, change, copy and remove. See [Script helpers](script-helpers.md#segments-groups-and-repetitions). |

`set` and `setText` throw for a field number above 1,000, or a repetition, component or subcomponent above 65,536: everything before it would be written out empty. X12's `set` has the same limits.

A null field is null as a whole. Only its first component is null too, and the ones after it are absent: with `PID|1||||""`, `isNull('PID.5')` and `isNull('PID.5.1')` are true and `isNull('PID.5.2')` is not. So ask for the field before you ask for one of its components:

```js
if (msg.isNull('PID.13') || msg.isNull('PID.13.1')) channelMap.phone = 'clear';
else if (msg.get('PID.13.1')) channelMap.phone = msg.getText('PID.13.1');
// Otherwise the sender says nothing about the phone number.
```

Senders write a line break in report text in several ways. `getText` reads them so:

| In the message | `getText` gives |
|---|---|
| `\.br\`, `\X0A\` | a line feed (`\n`) |
| `\X0D\`, `\X0D\\X0A\`, `\X0D0A\` | a carriage return (`\r`), or both (`\r\n`) |
| a line feed in the text itself | a line feed; one before what looks like a segment ends the field |
| a carriage return in the text itself, alone or before a line feed | only the text before it: a carriage return always ends the segment, and no path reads the rest |
| `\\.br\\`, `\\X0A\\` (escaped twice) | a line feed between two backslashes |
| `\.br` without its end, RTF such as `\par` | as written |

To have one kind of line end, use `msg.getText('OBX.5').replace(/\r\n?/g, '\n')`. The other formatting (`\H\`, `\N\`, `\.sp\`, `\.in\`, `\.ti\`, `\.fi\`, `\.nf\`, `\.ce\`) stays as written, because it says how to lay the text out and stands for no character.

`setText` writes a line feed as `\X0A\` and a carriage return as `\X0D\`, which every text field may hold. For a receiver that wants `\.br\`, which HL7 allows only in fields of the type FT, in a message whose escape character is `\`:

```js
const lines = report.split(/\r\n?|\n/).map((line) => {
  msg.setText('OBX.5', line);
  return msg.getRaw('OBX.5');
});
msg.set('OBX.5', lines.join('\\.br\\'));
```

`getText` decodes a hex escape (`\X..\`) as bytes in the character set MSH-18 names when you call it. Only the first repetition of MSH-18 counts. When MSH-18 is `UNICODE UTF-8`, or plain `UNICODE` as HL7 2.3 wrote it, the bytes are UTF-8: `caf\XC3A9\` is `café`. Case, spaces, `_` and `-` in that name are ignored, so `Unicode_UTF8`, `UTF-8` and `UTF 8` count too. A run of bytes that is not valid UTF-8, such as a lone Latin-1 byte (`caf\XE9\`), is read byte by byte as described next, so no byte is lost. Otherwise (no MSH-18, `ASCII`, `8859/1` or any other value), each byte is one character: 0x80 to 0x9F are read as Windows-1252, so `\X93\q\X94\` is `“q”`, and every other byte as Latin-1, so `\XE9\` is `é`. Windows-1252 leaves 0x81, 0x8D, 0x8F, 0x90 and 0x9D undefined; those stay as the C1 control characters with the same number. Escapes next to each other (`\XC3\\XA9\`) are decoded as one run of bytes. `\X000D\` and `\X000A\`, which HAPI writes, are a carriage return and a line feed. `setText` writes non-ASCII characters as they are, not as hex escapes.

Some senders write a hex escape as a Unicode code point instead: `\X2019\` for `’`. MSH-18 has no value that says so, so the channel does: turn on "The sender writes hex escapes as Unicode code points" in the HL7 v2 settings under the source transformer (D-392). Then an escape of 4, 8, 12… digits is read four digits per character, whatever MSH-18 says: `\X2019\` is `’` and `\X201C201D\` is `“”`. Two exceptions keep other senders' text right: an escape made only of `0D` and `0A` (`\X0D0A\`) stays line breaks, and when MSH-18 says UTF-8, an escape whose digits are valid UTF-8 with a byte of 0x80 or more (`\XC3A9\`) is read as UTF-8, unless it is half of a surrogate pair with the escape beside it (`\XD83D\\XDC89\` is one emoji). Two-digit escapes beside them are read by MSH-18 as above, so `\X93\` next to `\X2019\` still reads as `“`. A run of code-point escapes that would leave half of a surrogate pair is kept as written, whole. The setting applies to the message the channel received, wherever its scripts get it as `msg`, and in a script's test run. It does not apply to a destination's response, which comes from another system: a response transformer, and its test run, read the response's hex escapes by its own MSH-18 alone. A script's own `parseHL7(text)` reads by MSH-18 alone.

Every number in a path counts from 1, as in the HL7 spec: `PID.3[2]` is the 2nd repetition and `OBX[2]` the 2nd OBX segment. Mirth's E4X indexes count from 0, so when porting a script, Mirth's `[n]` becomes `[n+1]`: `msg['PID']['PID.3'][1]` is `msg.getRaw('PID.3[2]')`, and `msg['OBX'][1]['OBX.5']` is `msg.get('OBX[2].5')`.

### Find the path of a value

The message browser shows a stored HL7 message field by field, each with the path that `get`, `getRaw` and `getText` take, and the source field of a [Mapper](#mapper-steps) or [Message Builder](#message-builder-steps) step. Open a message, choose the stage (**Raw**, **Transformed**, **Sent**) and:

- Type in **Find a field**: a path (`PID.5`, `OBX[2].5.1`, also `PID-5`), a part of a field's name (`birth`), or a part of a value.
- Select a path to copy it. The button at the end of a row copies the value as `getText` returns it; on a row whose components follow in rows of their own, it copies what `getRaw` returns.
- Turn on **Empty fields** to see the fields between the filled ones too.
- Choose **Text** for the message as it is stored, with the end of each line, and any character that would not be seen, made visible. The copy button there copies it unchanged.

Of 33 segments, the viewer shows the names of the fields. Others, such as ERR, GT1, FT1, IN2, RXE, RXD and Z-segments, show paths only (D-578).

### See what a transformer changed

Open a message in the message browser, choose one stage, and under **Compare with** another one, of the same connector or of another: **Source: Raw** with **Lab: Sent**, for example. Two HL7 messages are compared by path. Each value that differs has a line with its path and both values, as they are encoded, and a segment that only one of them has is one line. A value that is missing counts as an empty one. **Text** shows the two texts beside each other, as it does for JSON, XML and anything else.

Both choices stay while you go to another destination or message, so you can look at what each was sent.

### Find messages by a value of their own

A channel can keep values of each message, such as the MRN or the accession number, as columns of the message browser. To set one up:

1. Set a map variable in a source transformer step: `$c('mrn', msg.get('PID.3.1'))`. A Mapper step does the same.
2. In the channel editor, open **Settings** → **Metadata Columns** and add a column: its name (`MRN`), its type, and the name of the variable (`mrn`, not `${mrn}`).
3. Save and deploy the channel. Messages received from then on have the value once their source transformer has run. Earlier messages do not get it, and neither does one that the source filter dropped or whose source scripts failed: look for those by their content or status.

The message browser then has the column. Select its heading to sort by it; messages without a value come last. Under **Metadata column**, choose it and type the value to find: the whole value, not a part of it, and text with the same upper and lower case.

- The value is the one that the variable has after the source transformer, in the connector map, the channel map or the source map, the first of them that has it. What a destination sets later does not count.
- A **Number** that is not a number is left out. **True or false** is true for `true`, in upper or lower case, and false for any other value. A **Timestamp** is kept as the variable has it, so it sorts by time only when its text does, as an ISO time or an HL7 timestamp does. A JavaScript `Date` is kept as its ISO time.
- A value is stored under the name its column had. After a rename, older messages show nothing in the column and are not found by it.
- The values are stored as readable text, also when the channel encrypts its content, and in every storage mode. They go when the message is deleted.

### `createACK(originalRaw, ackCode, textMessage?)`
Builds an HL7 ACK for the original message. `ackCode` is the acknowledgment code
(e.g. `AA`, `AE`, `AR`); `textMessage` is optional and goes in MSA-3. The ACK swaps the
sending and receiving application and facility, stamps MSH-7 with the UTC offset
(`20261115143000-0500`), sets MSH-9 to `ACK^<trigger>^ACK`, gives itself a new control id in
MSH-10 and echoes the original MSH-10 whole in MSA-2.

```js
const ack = createACK(rawData, 'AA');
$r('ack', ack); // expose it to the response
```

## Dates, encodings, hashes and UUIDs

`Dates`, `Base64`, `Hex`, `Hash` and `newUUID()` are in every script. [Script helpers](script-helpers.md) describes them, with the Mirth call each one replaces.

```js
const seen = Dates.convert(msg.get('PV1.44'), 'yyyyMMddHHmm', 'yyyy-MM-dd HH:mm', { zone: 'America/Chicago', toZone: 'UTC', ignoreRest: true });
```

## Optional IO bridges

These globals exist **only when the host enables them** for the channel (they are absent
otherwise, so guard with `typeof`). They are `async` — `await` them. Outbound HTTP is
subject to SSRF protection: requests to loopback, private, link-local (including cloud
metadata at 169.254.169.254), CGNAT and other reserved addresses are blocked, both as IP
literals and when a DNS name resolves to one. Where the server goes through a proxy, a name that
it cannot look up itself is blocked too, unless the administrator allows those
([deployment](../ops/deployment.md#behind-an-outbound-proxy)). Redirects are **not** followed (the 3xx response
is returned to your script), and response bodies are capped at 10 MB. To reach an internal
system, either use a destination connector or have the server administrator list the host in
`SCRIPT_HTTP_ALLOWED_HOSTS` (comma separated host names or IP addresses, matched exactly).
Listed hosts are reachable although their address is private; redirects are still not
followed and the size cap still applies. `body` is the answer's text in the charset its
Content-Type declares, else UTF-8 (a byte order mark wins over both and is left out). What could
not be read is U+FFFD, and a warning in the log then names the host. A gzip, deflate, br
or zstd answer is decompressed, and its `content-encoding` stays in `headers`; one of more than 10 MB decompressed is refused like any other of that size, and
one in another coding is not decompressed, with the same warning.

| Function | Signature | Description |
|---|---|---|
| `httpFetch` | `httpFetch(url, { method, headers, body, timeout }?)` → `{ status, statusText, headers, body, charsetError? }` | Outbound HTTP request. `headers` has each header of the answer by its name in lower case, and one that came more than once, such as `set-cookie`, is a list: `[res.headers['set-cookie'] ?? []].flat()` is a list either way (D-654). `charsetError` is there when the body could not be read as it was sent: bytes that are not valid in the charset it declares, a charset or compression the server does not know, or compressed data that is damaged. It says why. `body` then holds what could be read, with U+FFFD for the rest, or the compressed bytes read as text, which may hold no U+FFFD at all (D-555). The call does not throw for it, so look before you put `body` into a message: `if (res.charsetError) throw new Error(res.charsetError);` |
| `dbQuery` | `dbQuery(dataSourceName, sql, params?)` → rows | Parameterized query against a named [Data Source](#data-sources). Never string-interpolate values into `sql`. |
| `routeMessage` | `routeMessage(channelName, rawData)` → `{ success, messageId, filtered, error?, response?, charsetError? }` | Route a message to another channel, and look at the result. The message there gets the correlation id of this one. Always `await` it, above all when `rawData` is or holds the path of an image that a DICOM Listener stored: the Listener keeps the image for as long as a message with that id needs it, and without `await` the script can end before the other channel has the message ([DICOM](connector-reference.md#how-long-an-image-is-kept)). `messageId` is the number of the message there. `success` is false, with a text in `error`, when the target has the message and answers with an error. Nothing is thrown then, so a script that does not look goes on as if it had worked; `if (!r.success) throw new Error(r.error)` makes the error the script's own. The target's response mode decides what it answers: with "On receipt" every message it stored is a success, told at once and without a `response`, before the target has processed it (D-501), and with "After source transformer" an error of its destinations or its postprocessor shows in the target only (D-480). A target with response mode "None" gives `success: true` for every message it stored, and no `response`. A `response` beside `success: false` may be the answer of a destination that worked, so never pass it on without looking at `success`. Reprocess a failed message in the target: calling `routeMessage` again makes a second message there, and a JavaScript destination that queues does so at every retry when its script throws. Throws when the target gives no answer: it is not started, or it did not store the message. When the server failed while storing the message (`Failed to initialize message`), the target may have it: look there first. A script that does not catch the exception fails, and a queue runs it again. Throws `Channel routing loop detected`, and sends nothing, when the message has gone from channel to channel 25 times, by `routeMessage` and CHANNEL destinations together, also through queues and restarts. A script that catches it hides the loop: let it fail the message. In a JavaScript destination the send then ends in ERROR at once, also when it queues: reprocess the message once the loop is gone (D-468). When it is the target whose hand-off is refused, the target records an error, which is a result as after any other. A destination that is queued in the target has not failed. `filtered` is true when the target's filter rejected the message. `charsetError` says that `response` is a partner's answer with [bytes that could not be read](connector-reference.md#answers-that-could-not-be-read-as-they-were-sent). |
| `getResource` | `getResource(name)` → `string \| null` | Load a configured resource by name. |
| `getCollection` | `getCollection(name)` → `{ store, find, update, delete }` | Read/write a durable keyed record store. See [Collections](#collections). |

`NaN`, `Infinity` and a date that is not valid have no JSON form. In the options of `httpFetch`,
the parameters of `dbQuery`, and the fields, conditions, changes and options you give to a
collection, they are a script error that
names the place (`dbQuery: params[1] is NaN, which would be sent as null`), and nothing is sent.
Check the number first, and pass `null` for an empty value. A parameter of `dbQuery` that is
`undefined` is NULL, as `null` is.

> Wiring status: all bridges above (`getResource`, `httpFetch`, `routeMessage`, `getCollection`,
> `dbQuery`) are wired into the production engine.

## Data Sources

`dbQuery(dataSourceName, sql, params?)` runs a parameterized query against a **Data Source** —
a database connection profile an admin defines under **Data Sources** in the admin UI (database
type, host, port, database, user, password). The database is PostgreSQL, MySQL, MariaDB or Microsoft SQL Server. Credentials live server-side, encrypted at rest; scripts never
see them and can only reach configured sources.

```js
const [order] = await dbQuery('reporting-db',
  'SELECT report FROM reports WHERE accession = $1 ORDER BY created_at DESC LIMIT 1',
  [accession]);
```

- **Parameterized only** — pass values as `params` (`$1, $2, …` for PostgreSQL, `?` for each on MySQL
  and MariaDB, `@p1, @p2, …` for SQL Server); never build SQL by string concatenation.
- **Read-only by default** — a data source rejects writes unless an admin marks it read-write.
- Bounded by a per-source statement timeout and a max-rows cap (a larger result set fails loud).
- What a statement sets for its session (`SET`, a lock, a temporary table) is gone for the next one, but for what a trigger, a view, the default of a column or the like does.
  A statement that begins a transaction must end it, or it fails and what it wrote in it is undone.
  Read an id that PostgreSQL made with `RETURNING`: `lastval()` in a query of its own can give another message's.
- PostgreSQL takes several statements in one text only without `params`, and gives the rows of the first that returns some.
- Dates, times and large numbers come back as text, as they stand in a DATABASE source's message
  ([connector reference](connector-reference.md#database-what-it-does)).

On MySQL and MariaDB:

```js
const [slot] = await dbQuery('ris-schedule',
  'SELECT id, room FROM slots WHERE accession = ? ORDER BY starts_at DESC LIMIT 1',
  [accession]);
```

- A read-only data source takes one query: `SELECT`, which may start with `WITH`, or `TABLE`, `VALUES`, `SHOW`, `DESCRIBE` or `EXPLAIN`.
  It refuses a `CALL`, also of a procedure that only reads, the words `OUTFILE` and `DUMPFILE`, also in quoted text (pass that text as a parameter),
  and comments that the server runs (`/*! */`). Mark the data source read-write for those, and give it a login that may do no more than it needs.
- A read-write data source runs one statement at a time. A role that a procedure chooses can stay for a later statement.
- What the server works out, such as `COUNT(*)`, `SUM(...)` or a comparison, is a large number to MySQL, so it is text: `Number(row.n)`. MariaDB gives a comparison as a number, for which that is right too.
- Pass a date or time as text in MySQL's own form, such as `'2026-01-15 08:30:00'`. An ISO text that ends in `Z` is refused for a `DATETIME`.
- A write returns `[{ insertId }]` when it made a new id, and otherwise `[]`. A `CALL` returns the rows of its first result.
- Without TLS, MySQL 8 needs its public key in the data source to log in after it restarts
  ([connector reference](connector-reference.md#database-security)).
- On MariaDB the login can be one with `mysql_native_password` or `ed25519`.

On SQL Server:

```js
const [order] = await dbQuery('lis-orders',
  'SELECT TOP (1) id, status FROM orders WHERE accession = @p1 ORDER BY created_at DESC',
  [accession]);
```

- The login is a SQL Server login, not a Windows one. For a named instance, the host is `server\INSTANCE`.
- A read-only data source takes one `SELECT`, which may start with `WITH`. It refuses a stored procedure, several statements and
  `DECLARE`, also when they only read, and `NEXT VALUE FOR`, `OPENQUERY`, `OPENROWSET` and `OPENDATASOURCE`, which can change
  something from inside a `SELECT`: mark the data source read-write for those, and give it a login that may do no more
  than it needs. `FOR JSON` and `FOR XML` go in a subquery: `SELECT (SELECT id FROM orders FOR JSON PATH) AS orders`.
- A value arrives as text, but for `true` and `false`, and SQL Server converts it to the type of the column it is
  compared with. Where it must be a whole number, say so: `TOP (CAST(@p1 AS int))`.
  Bytes go as hex text: `CONVERT(varbinary(max), @p1, 2)`.
- A parameter that the SQL does not use is an error, so `'@p1'` in quotes is one too.
- A read-write data source runs a text of several statements without a transaction, unless the text begins and ends one.
  It returns the rows of the first result.

## Collections

A **collection** is a durable, queryable keyed record store whose records expire, shared across
channels. Define one under **Collections** in the admin UI (a name, the field names records
are indexed by, and a default TTL). Then `getCollection(name)` returns a handle:

- `await store(fields, payload, options?)` — append a record. `fields` keys must be among the
  collection's indexed fields; `payload` is your value (HL7/JSON/text — you parse it).
  `options` may override the TTL with `{ expireAt }` (ISO) or `{ ttlSeconds }`; otherwise the
  collection default applies. `store()` always adds a new record (no upsert). Any other option is
  ignored, and `{ ttlSeconds: 0 }` stores a record that is never found. A field that is `undefined`
  is not stored. The life is set when the
  record is stored: a later change of the collection's default does not change it.
- `await find(match, options?)` — query. `match` is equality on indexed fields; `options.filter`
  adds more field predicates (a scalar is equality, an array is `IN`, multiple fields are AND'd);
  `options.latest` returns only the single newest match; `options.limit`/`options.order` page and
  order by creation time (default newest-first). Returns an array of
  `{ id, fields, payload, expireAt, createdAt }`. A record whose life is over does not match, and is
  deleted for good within about a day, whether or not the data pruner is on. With
  `latest` that means the newest record that lives on, so give the records of one key the same life:
  an older order that never expires is found once a newer one has expired. A condition that is
  `undefined`, such as a map entry that nobody set, is a script error: without it the search would
  find the records of others. So is a `match` or a `filter` that is itself `undefined` or `null`. For
  a condition you mean to leave out, leave out its key; `find()` and `find({})` find every record.
- `await update(id, changes)` — change one record by its `id`. `changes` may hold `fields`
  (replaces the whole field set, so a field that is `undefined` is gone from the record), `payload` and `expireAt` (ISO, or `null` to never expire);
  keys you leave out stay as they are, the expiry too: an update does not renew a record's life.
  Returns the updated record, or `null` if it no longer exists (deleted or pruned) or has expired
  and the changes do not give it an `expireAt` that is still to come, or `null`.
- `await delete(id)` — remove one record by its `id`. Returns `true`, or `false` if it was
  already gone.

Reads/writes hit the database directly (no caching). Collections are not a secret store — any
channel script can read any collection by name.

**Order/report matching** — an orders channel stashes each order; a reports channel later pulls
the newest matching order to build the outbound report:

```js
// Orders channel — store each inbound order
await getCollection('orders').store(
  { accessionNumber: msg.get('OBR.3.1'), institutionName: channelMap.institution, orderControl: msg.get('ORC.1') },
  msg.toString(),
);

// Reports channel — grab the newest NW/SC/XO order for this accession
const [order] = await getCollection('orders').find(
  { accessionNumber: msg.get('OBR.3.1'), institutionName: channelMap.institution },
  { filter: { orderControl: ['XO', 'NW', 'SC'] }, latest: true },
);
if (order) {
  channelMap.orderPayload = order.payload;
  // The order is reported: drop it so it can't match again.
  await getCollection('orders').delete(order.id);
}
```

### Routing once

A script that a server stop interrupts runs again from its start, and so does a JavaScript destination at each retry of its queue. Each run calls `routeMessage` again, and the target gets one more message (D-496). When that must not happen, keep what was routed, and its answer, in a collection. This one is named `routed`, with the fields `message` and `target`, for a JavaScript destination that queues:

```js
const key = { message: channelId + ':' + connectorMessage.messageId, target: 'Lab Results' };
const [before] = await getCollection('routed').find(key, { latest: true });
let result;
if (before) {
  result = JSON.parse(before.payload);
} else {
  result = await routeMessage('Lab Results', connectorMessage.content);
  await getCollection('routed').store(key, JSON.stringify(result));
}
```

- The target still gets a second message when it has stored the first and `store` is not done: the server stops or the channel is halted in between, the script's time limit ends while it waits for the target, or `store` fails. Give the script a time limit longer than the target takes.
- A collection refuses a record of more than 1 MiB, each time. Where the answer can be that large, keep only what the script needs of it, such as `{ success: result.success, messageId: result.messageId }`.
- An answer with `success: false` is kept too, since the target has the message. Reprocess it in the target.
- A Resend of the destination finds the record and routes nothing until the record expires or is deleted. Reprocess makes a new message with a number of its own, which is routed.
- Give the collection a default life longer than a message can wait on the queue: once the record has expired, the message is routed again. With a retry count of 0 it can wait without end, so set one, or take a life longer than any outage you allow for. The answer may hold patient data.
- A JavaScript destination without a queue does not need it: when its script reads `connectorMessage`, a message that a server stop interrupts there ends in ERROR and is not run again.
- Other scripts have no `connectorMessage`. Use something the sender gives every message once, such as MSH-10 with the name of the sender, in its place. A sender that uses it twice gets its second message routed nowhere.

## Code templates

`FUNCTION`-type code templates whose contexts match the current script stage are prepended
to your script before compilation, so their functions are callable directly by name.
`CODE_BLOCK` templates are editor snippets and are not injected.

## Examples

**Filter** — accept only ADT messages:

```js
return msg.get('MSH.9.1') === 'ADT';
```

**Transformer** — enrich the channel map and rewrite a field:

```js
channelMap.mrn = msg.get('PID.3.1');
msg.set('PID.8', 'U'); // normalize sex to Unknown
logger.info('Normalized message ' + msg.messageControlId);
```

**Async transformer** (requires `httpFetch` enabled):

```js
const res = await httpFetch('https://api.example.org/lookup?mrn=' + channelMap.mrn, {
  method: 'GET',
  timeout: 5000,
});
if (res.charsetError) throw new Error(res.charsetError);
if (res.status === 200) {
  channelMap.enrichment = res.body;
}
```
