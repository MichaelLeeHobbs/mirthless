# Script helpers

Every script has these helpers, beside what [the scripting API](scripting-api.md) gives it. The script editor completes them and shows what each one takes. They need no `await`.

| Helper | For | In Mirth Connect |
|---|---|---|
| [`Dates`](#dates) | Reading, writing, converting and calculating with dates and HL7 timestamps, in any time zone | `DateUtil`, `SimpleDateFormat` |
| [`Base64`, `Hex`](#base64-and-hex) | Binary data as text, such as a PDF in OBX-5 | `FileUtil.encode`, `FileUtil.decode` |
| [`Hash`](#hashes) | SHA-256 and HMAC-SHA-256 | `HashUtil`, `MessageDigest`, `Mac` |
| [`newUUID()`](#uuids) | A new random UUID | `UUIDGenerator.getUUID()` |
| [`msg.segments`, `msg.groups`, `msg.repetitions`, `msg.insertSegment`](#segments-groups-and-repetitions) | Going through and changing the segments of an HL7 v2 message | `for each`, `createSegment`, `createSegmentAfter`, a `getSegmentsAfter` code template |

A helper that cannot do what it is asked throws, and the message ends in ERROR with the reason, unless the script catches it. That goes for an option it does not have (`timezone` for `zone`) and for an option that is `undefined`, which is mostly a configuration value that nobody set. An error never repeats a date or data it was given, since that may be a birth date.

There is no helper for files. A script has no file system: read with a File or SFTP source or with `getResource`, and write with a destination. There is none for MD5 and SHA-1, which are broken, nor for URLs, because JavaScript has `encodeURIComponent` and `decodeURIComponent`. A text that `java.net.URLEncoder` encoded has `+` for a space, which `decodeURIComponent` leaves as it is.

## Dates

A date is an ordinary JavaScript `Date`: a moment, without a zone. The zone matters when a text is read or written, so each call takes one as `{ zone }`: a name such as `America/New_York`, or an offset such as `-05:00`. Without one it is the zone of the server, as in Mirth and as with `new Date()`.

An administrator sets the zone of the server in one place, the environment variable `TZ` ([deployment](../ops/deployment.md#first-install)), and **System Info → Overview** shows it. A container without `TZ` runs in UTC. For channels that come from Mirth, set it to the zone of the Mirth server: an export does not say which that was, so the import names the zone here and asks you to compare. Name the zone in the script when a text means the time of one place, such as that of a lab in another city.

| Call | Gives |
|---|---|
| `Dates.now(pattern?, { zone }?)` | The time now as text, `yyyyMMddHHmmss` without a pattern. |
| `Dates.parse(text, pattern, { zone, ignoreRest }?)` | The `Date` a text says. |
| `Dates.format(date, pattern, { zone }?)` | A `Date` as text. |
| `Dates.convert(text, fromPattern, toPattern, { zone, toZone, ignoreRest }?)` | A text by another pattern. It is read in `zone` and written in `toZone`, or in `zone` too when there is no `toZone`. |
| `Dates.parseHL7(text, { zone }?)` | `{ date, precision, offset, zone }` of an HL7 timestamp (TS or DTM). |
| `Dates.formatHL7(time, { zone, precision, offset }?)` | An HL7 timestamp, of a `Date` or of what `parseHL7` gave. |
| `Dates.add(date, amounts, { zone }?)` | A later `Date`, or an earlier one with negative numbers. |
| `Dates.age(birthDate, { at, zone }?)` | `{ years, months, days }` of someone born on the day of an HL7 timestamp, today or at a `Date`. |

```js
const born = Dates.convert(msg.get('PID.7'), 'yyyyMMdd', 'MM/dd/yyyy', { ignoreRest: true });
const { years } = Dates.age(msg.get('PID.7'));

// A result from a lab in Chicago, for a partner that wants UTC
const observed = Dates.parseHL7(msg.get('OBR.7'), { zone: 'America/Chicago' });
msg.set('OBR.7', Dates.formatHL7(observed, { zone: 'UTC', offset: true }));

const due = Dates.format(Dates.add(observed.date, { days: 30 }), 'yyyy-MM-dd');
```

### Patterns

The patterns are those of Mirth's `DateUtil` (Java's `SimpleDateFormat`): `yyyy` and `yy`; `MM`, `M`, `MMM` (Jan) and `MMMM` (January); `dd` and `d`; `HH` and `H` (0 to 23); `hh` and `h` with `a` (AM or PM); `mm`, `ss` and `SSS`; `EEE` (Mon) and `EEEE` (Monday), to write only; `Z` (`-0500`), `XX` (`-0500` or `Z`) and `XXX` (`-05:00` or `Z`); `X` (`-05`), to write only. Text goes between single quotes: `yyyy-MM-dd'T'HH:mm:ss`. Names are English.

It is stricter than Java where Java gives a wrong date without an error:

| | Java | Here |
|---|---|---|
| `hh` without `a` | 14:30 is written as `0230` | An error that says to write `HH` |
| `YYYY`, `DD` | The year of the week, the day of the year | An error that says to write `yyyy`, `dd` |
| A date there is none of, such as month 13 or 30 February | Counts on into the next year or month | An error |
| Text after what the pattern reads: `20260105143000` by `yyyyMMdd` | Left out | An error, unless you give `{ ignoreRest: true }` |
| `S` or `SS` | Milliseconds without their zeros | An error; write `SSS`, or use `formatHL7` |

A text with two digits for a year is read as Java reads it: from 79 years ago to 20 years ahead.

### HL7 timestamps

`parseHL7` reads a timestamp that stops anywhere from the year on and says in `precision` how much it had: `year`, `month`, `day`, `hour`, `minute`, `second`, `tenth`, `hundredth` or `millisecond`. `offset` is there when the timestamp has one, and then `zone` is not used. `formatHL7` writes it back with the same precision, and with an offset if it had one; the options change that. A plain `Date` is written to the second, with its offset.

A timestamp without a time of day keeps its date in every zone: a birth date is the same day everywhere.

### When the clocks change

`Dates.add` keeps the time of day for `days`, `weeks`, `months` and `years` and counts `hours`, `minutes` and `seconds` as time that passes, so a day can be 23 or 25 hours. A month that is too short gives its last day: 31 January and one month is 28 February. A local time that the clocks showed twice in autumn is read as the first of the two, as JavaScript does, where Mirth took the second. One they skipped in spring is read an hour later. Someone born on 29 February has a birthday on 1 March in other years.

## Base64 and Hex

`Base64` and `Hex` have the same three calls.

| Call | Gives |
|---|---|
| `Base64.encode(data)` | The base64 of a text (as UTF-8), of bytes in a `Uint8Array`, or of a message or a segment. One line, where Mirth's `FileUtil.encode` breaks it every 76 characters. |
| `Base64.decode(text, { charset }?)` | The text that was encoded. The charset is `utf-8`, or `windows-1252`, which also reads Latin-1. Bytes that are not UTF-8 are an error. |
| `Base64.decodeBytes(text)` | The bytes, as a `Uint8Array`: for a PDF, an image or anything else that is not text. |

`Base64` reads the URL-safe alphabet, text without its `=` and text in lines too. Anything else that is not base64 is an error, where Mirth leaves it out. A call takes up to 75,497,472 characters, enough for a document of 50 MB as base64. Data that is `undefined`, such as a field the message does not have, is an error; empty text gives empty text.

```js
const pdf = Base64.decodeBytes(msg.get('OBX[2].5.5'));
if (Hex.encode(pdf.subarray(0, 4)) !== '25504446') throw new Error('The document is not a PDF');
channelMap.note = Base64.decode(Base64.encode('Ünïcode'));
```

## Hashes

`Hash.sha256(data, encoding?)` and `Hash.hmacSha256(key, data, encoding?)` take text (as UTF-8) or bytes. They give hexadecimal, or base64 when the encoding is `'base64'`.

```js
const once = Hash.sha256(msg.toString());
const signature = Hash.hmacSha256('the shared secret', msg.toString(), 'base64');
```

Keep a secret in the configuration map, not in a script. A hash of a name or a record number is still patient data: anyone who can guess the number can compute it again.

## UUIDs

`newUUID()` gives a random UUID (version 4), such as `0b8f1c52-6d0b-4b52-9a3e-0f6f7a1c9f11`.

## Segments, groups and repetitions

These are methods of an HL7 v2 message: `msg`, `tmp` or what `parseHL7` gives.

| Call | Gives |
|---|---|
| `msg.segments(name?)` | The segments with the name, or all of them, in the order of the message. |
| `msg.groups(start, { until }?)` | Each segment named `start` with those after it, up to the next one, or up to the first that `until` names (a name or a list). |
| `msg.repetitions(field)` | The repetitions of a field: `msg.repetitions('PID.3')`, `msg.repetitions('OBX[2].5')`. |
| `msg.insertSegment(segment, place?)` | Puts in a segment and gives it. `segment` is a name (`'NTE'`), a whole segment as text (`'NTE\|1\|\|Hello'`), or a segment to copy, also of another message. `place` is `{ after: segment }` or `{ before: segment }`; without one it goes to the end. |

`getRaw` is right for "is there anything in it": `get('OBX.5')` is the first component only, which is empty in `^application^pdf^Base64^...`.

A **segment** has `name`, `get`, `find`, `getRaw`, `getText`, `isNull`, `set`, `setText`, `setNull` and `delete`, which work as [those of the message](scripting-api.md#hl7-helpers). Its paths have the name of the segment and no number: `obx.get('OBX.5.1')`. `obx.repetitions('OBX.5')` gives the repetitions of a field, and `obx.remove()` takes the segment out of the message. It stays the same segment when others are put in or removed.

A **repetition** has the same calls but `delete`, with the paths of its field: `id.get('PID.3.5')`.

A **group** has `first`, the segment it starts with, and `segments(name?)` and `groups(start, { until }?)`, which look only inside it. It is the group as it was at the call: a segment inserted later is not in it.

All of them turn into their HL7 text with `String(...)` and `join`, and when they are put in a map.

```js
// Number the results and leave out the empty ones
let number = 0;
for (const obx of msg.segments('OBX')) {
  if (!obx.getRaw('OBX.5')) obx.remove();
  else obx.set('OBX.1', number += 1);
}
```

```js
// Each order with its results, and each result with its notes. ORC starts the next order.
for (const order of msg.groups('OBR', { until: 'ORC' })) {
  for (const result of order.groups('OBX')) {
    const notes = result.segments('NTE').map((nte) => nte.getText('NTE.3')).join(' ');
    logger.info(order.first.get('OBR.4.1') + ' ' + result.first.get('OBX.3.1') + ': ' + (notes ? 'with notes' : 'no notes'));
  }
}
```

```js
// A note after the last result, and the record number of one kind
const results = msg.segments('OBX');
msg.insertSegment('NTE', { after: results[results.length - 1] }).setText('NTE.3', 'Checked & released');

const mrn = msg.repetitions('PID.3').find((id) => id.get('PID.3.5') === 'MR');
if (mrn) channelMap.mrn = mrn.get('PID.3.1');

// Keep only that one
msg.set('PID.3', msg.repetitions('PID.3').filter((id) => id.get('PID.3.5') === 'MR').join('~'));
```

Each of these is an error, because the script would go on with less than it asked for: a name that is no segment name (`'obx'`), a path of another segment, a write to a segment that is no longer in the message, a place that is `undefined` because the message has no such segment, and a copy from a message with other encoding characters.

## From Mirth to here

The import converts most of these by itself, in a draft that you accept: see [Scripts from Mirth](mirth-scripts.md).

| Mirth | Here |
|---|---|
| `DateUtil.getCurrentDate('yyyyMMdd')` | `Dates.now('yyyyMMdd')` |
| `DateUtil.convertDate('yyyyMMdd', 'MM/dd/yyyy', d)` | `Dates.convert(d, 'yyyyMMdd', 'MM/dd/yyyy', { ignoreRest: true })` |
| `DateUtil.getDate('yyyyMMdd', d)` | `Dates.parse(d, 'yyyyMMdd', { ignoreRest: true })` |
| `DateUtil.formatDate('yyyyMMdd', date)` | `Dates.format(date, 'yyyyMMdd')` |
| `UUIDGenerator.getUUID()` | `newUUID()` |
| `FileUtil.encode(new java.lang.String(s).getBytes())` | `Base64.encode(s)` |
| `new java.lang.String(FileUtil.decode(s))` | `Base64.decode(s)` |
| `for each (obx in msg['OBX']) { obx['OBX.5']['OBX.5.1'].toString() }` | `for (const obx of msg.segments('OBX')) { obx.get('OBX.5.1') }` |
| `msg['PID']['PID.3'][1]['PID.3.1'].toString()` | `msg.get('PID.3[2].1')` |
| `for each (id in msg['PID']['PID.3'])` | `for (const id of msg.repetitions('PID.3'))` |
| `msg['OBX'].length()` | `msg.segments('OBX').length` |
| `createSegment('ZPI', msg)` | `msg.insertSegment('ZPI')`. When the message has a `ZPI`, Mirth's call empties the first one and `insertSegment` adds another |
| `createSegmentAfter('NTE', msg['OBX'][0])` | `msg.insertSegment('NTE', { after: msg.segments('OBX')[0] })` |
| `delete msg['NTE'][0]` | `msg.segments('NTE')[0].remove()` |
