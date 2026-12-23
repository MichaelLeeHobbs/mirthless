# Scripts from Mirth

GalvaniGraph does not run Mirth's scripts: it has no E4X (`msg['PID']['PID.5']`), no Java classes and none of Mirth's script objects. The import turns each script into one in GalvaniGraph's own API, as a **draft**. A person reads the draft beside the Mirth script and accepts it. Until every draft that would run is accepted, the channel can be neither enabled nor deployed.

This covers filter rules, transformer steps, response transformers, the deploy, undeploy, preprocessor and postprocessor scripts, and the scripts of JavaScript Readers and Writers, also those that are off in Mirth. A script in which everything means the same here is imported as it is and is no draft. [Mapper](scripting-api.md#mapper-steps) and [Message Builder](scripting-api.md#message-builder-steps) steps come in as steps of their own and need no draft. So do [Rule Builder](scripting-api.md#rule-builder-rules) rules, as a rule with fields or as a script that the import writes complete. An Iterator is one script here, and a draft when a script in it had to be converted; what it was made from is then below it as a comment. Code templates are not converted: they are imported as written, and the preview names what in them has to be rewritten.

## From the import to a running channel

1. Import the channel, on the Dashboard with **Import**. The preview and the result name the scripts of each channel that became drafts, and say how many pieces of each are left to write. The result links to each channel.
2. Open the channel. A note above the tabs says how many drafts are on which tab, and each step, rule and script that is one says **Draft**.
3. Open a draft and choose **Review**. It shows Mirth's script beside the converted one, with what differs for some messages. Read both. **Test** in the editor runs the draft on a sample message.
4. Write the pieces that the import could not convert, if there are any (next section).
5. Choose **Accept** and save the channel. The save records who accepted which script, and when, in the [audit log](access-control.md): `MIRTH_DRAFT_ACCEPTED`, on the Events page under Access records. When that record cannot be written, nothing is saved. A draft that you replace by a script of your own is recorded in the same way.
6. Enable and deploy the channel. If the import had other reasons to leave it off, they are in the channel's description.

Each draft is accepted on its own. There is no button for all of them, because each has to be read. A draft that is off, or whose destination is off, does not stop the channel. A channel can still be enabled with a draft in it: a GalvaniGraph export or a Git repository can bring one, and someone can paste one. It stays enabled, and its next deploy is refused.

An accepted script keeps Mirth's below it as a comment, and **Compare** shows the two again. Delete the comment when you no longer need it.

**Importing the same channel again** with OVERWRITE keeps what you did to a script, as long as Mirth's own script is still the same. The import says how many it kept. A script that was changed in Mirth since then is a new draft.

## What a draft looks like

```js
// MIRTH DRAFT: made from the Mirth script below, and not in use until someone has checked and accepted it.
// What differs from Mirth:
// - PID.3.1: where the field or its segment is there more than once, or has subcomponents, Mirth has the XML of all of it, and this the first text that is not blank
$c('mrn', (msg.find('PID.3.1') ?? '').trim());
var table = notConverted('new Packages.com.example.UnitTable()', 'a Java class: use JavaScript, or Dates, Base64, Hex, Hash and newUUID');
// The script in Mirth:
//| channelMap.put('mrn', msg['PID']['PID.3']['PID.3.1'].toString());
//| var table = new Packages.com.example.UnitTable();
```

The first line is the mark that keeps the channel from running, and **Accept** takes it away. The text goes wherever the script goes: into a copy of the channel, an export, a backup and the channel's history.

`notConverted(mirth, why)` stands where the import does not know for certain what to write. It has Mirth's text and what to use instead. Write that piece yourself and take the call away. A script with one left cannot be accepted, and its channel cannot be deployed. In a test run the call throws, so the script stops there.

## What is converted

| Mirth | Draft |
|---|---|
| `msg['PID']['PID.5']['PID.5.1'].toString()` | `(msg.find('PID.5.1') ?? '').trim()` |
| `msg['PID']['PID.5']['PID.5.1'] = 'X';` | `msg.set('PID.5.1', 'X');` |
| `for each (obx in msg['OBX'])` | `for (obx of msg.segments('OBX'))` |
| `msg['OBX'].length()` | `msg.segments('OBX').length` |
| `delete msg['ZBD'];` | `msg.segments('ZBD').forEach((segment) => segment.remove());` |
| `channelMap.put('a', b)`, `$c('a', b)`, `channelMap.get('a')` | `$c('a', b)`, `($c('a') ?? null)`; the other maps in the same way |
| `DateUtil.convertDate(from, to, text)` and the rest of `DateUtil`, for patterns that mean the same here | [`Dates`](script-helpers.md#dates) |
| `UUIDGenerator.getUUID()` | `newUUID()` |
| `validate(value, default, replacements)` | `value \|\| default`, with a `replace` for each replacement |
| Java's text methods on a value from a map (`equals`, `contains`, `isEmpty`, `replaceAll`, `split`) | JavaScript's, where they do the same |
| `message` in a preprocessor | The same, set to `rawData` at the top |
| A variable that a script sets without declaring it | The same, declared at the top |

A variable that holds a segment or a field (`var pid = msg['PID'];`) is written out where the script uses it. Everything else in the script stays as it was written, comments and layout too.

## What is marked

These are left for you, each with what to use instead:

- Java classes (`Packages`, `java`, `SimpleDateFormat`), Mirth's response objects (`ResponseFactory`, `responseStatus`), attachments, `router`, `DatabaseConnectionFactory`, `FileUtil`, `createSegment`, `channelName` and the other objects of Mirth's script API.
- What Mirth's connectors put in a map and GalvaniGraph's do not, or in another form: `headers` and `parameters` of an HTTP request, `responseStatusLine` and `responseHeaders` of an HTTP answer, and names such as `uri` and `fileDirectory`.
- XML in a script: `<a/>`, `new XML(...)`, and searches such as `msg..PID` and `msg.OBX.(...)`.
- A comparison that has another result in Mirth than it seems to: a missing field `== ''` is never true there, and a value of a map is never `===` to a text.
- A whole segment or field used as text, a field whose name is computed, and a segment that is replaced.
- A field assigned to a field of another number without `toString()`, such as `msg['PID']['PID.9'] = msg['PID']['PID.5'];`. Mirth moves the XML with its old names in it.
- A variable that holds a value of a map on one way through the script and a text of the script on another, where Java and JavaScript do different things with it.
- The pieces that Java's `split` gave, where the script uses them as more than text, and other list functions on them than `join`, `slice`, `pop` and `shift`.
- Segments that are deleted while a loop goes through them. Mirth can skip some.
- A date pattern that is not written out, or that Java reads in another way than most people expect, such as `YYYY`, `DD`, or `hh` without `a`. The mark says what the old pattern did.
- MD5 and SHA-1. GalvaniGraph has only [hashes that are still safe](script-helpers.md#hashes).
- A field of a message that is not HL7 v2 and has another name here, and any change to such a message. Channels with Mirth's strict HL7 parser are among these.
- What a filter changes in the message. Here a filter only accepts or rejects.
- A script that cannot be read at all. It is one mark, with Mirth's script below it.

## Where a converted script can differ

The draft lists those that apply to it. They matter for messages that are unusual for the script:

- **A field that is there more than once.** Mirth's `toString()` gives the XML of all of them. The draft reads the first that is not blank. Writing to such a field fails the message in Mirth, and here it changes the first.
- **A field that is not there.** Some calls fail the message in Mirth, and here they go on with empty text. So does reading a repetition by a number past the last.
- **Numbers in a map.** Mirth's `${count}` writes `1.0`, and GalvaniGraph `1`.
- **Empty text in a map.** `if ($('x'))` is true in Mirth for an empty text that is in the map. Here it is false, as it is for a name that is not there.
- **A text that is too short.** `substring` past the end of a value of a map fails the message in Mirth. Here it gives what there is.
- **Subcomponents.** Where a component has none, Mirth finds nothing under it, and the draft reads its text as the first. Where the channel in Mirth leaves the parts of a component together (its data type has "Parse Subcomponents" off), a script that names one is marked for you to write.
- **A map looked up by a variable.** When a script writes out a name such as `responseStatusLine` in one place and looks it up by a variable in another, the draft says that nothing may be found under it here.
- **A value that is not set.** Written to a field, it is the word `null` in Mirth. Here it empties the field.

These hold for every script and are not listed in the draft:

- `$('name')` looks through the maps in GalvaniGraph's [order](scripting-api.md#maps).
- The spaces around a field's text are left out, as E4X does. `msg.get` keeps them.
- A `|` or a line break in a text that is written to a field is [encoded](scripting-api.md#hl7-helpers), so that it adds no field or segment. In Mirth it goes out as it is.
- A local time is that of the GalvaniGraph server ([time zones](script-helpers.md#dates)).
