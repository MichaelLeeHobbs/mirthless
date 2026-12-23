# Testing a whole channel

A test runs one message through a whole channel, from its preprocessor to the answer its sender gets, and shows what each destination would be sent. It sends nothing to any system, and stores no message, queue entry or file.

Save the tests with the channel as cases, and run them after each change: on the **Tests** tab of the channel editor, or over the API. To try a single script, use **Run** in the script editor.

## In the channel editor

1. Open the channel's **Tests** tab and press **New test case**. Give it a name and a made-up message. **Generate fake ADT** writes one for an HL7 channel.
2. Press **Run**. When the channel asks for something that the case does not say, such as what a partner answers or what `httpFetch` gives, the result lists it. **Add to the case** puts an empty answer for each in the case. Fill them in, and run it again.
3. Read what came out. When it is right, press **Expect this result**, and take out what you do not want to check.
4. Press **Save test case**. The editor shows the fields of an HL7 message that can name a person, and asks whether the case is made up. Look at each before you say so.

After a change to the channel, save the channel and press **Run all**. A case that fails says what differs; open it and run it to see what was expected beside what came out. If the new value is right, **Expect the new value** takes it into the case.

A test runs the channel as it was last saved, or as it is deployed when you choose that, never with changes that are not saved. The results stay on the page only: they are gone after a reload, and those in the list also when the channel is saved.

Reading the cases needs `channels:read`. Running a single one, and saving or deleting them, needs `channels:write`. **Run all** needs `channels:write` or `channels:deploy`.

## Compare stored messages

Before you deploy a change, see what it does to the messages that really came in. On the **Tests** tab, choose how many of the last messages to take and press **Compare**. Each runs through the deployed channel and through the saved one, with nothing sent or stored, and the page lists those that come out differently. Open one to see both side by side.

| Result | Means |
|---|---|
| Same | Both versions send the same content to the same destinations, give the sender the same answer, fill the same variables and metadata columns, ask other systems for the same and fail the same way. Such messages are only counted |
| Differs | Something is not the same. That may be just what your change is for |
| Not comparable | Nothing differs, but the page names what is not known, so it proves nothing |
| Not run | The comparison ended before it. Press **Compare** again |

Both versions get what the message had: its text, its source map, the time it was received and what each destination was answered then. The configuration map and the global map are as they are now. The global channel map holds only what the deploy scripts put there, so a channel whose other scripts write to it, or read an entry that no deploy script names, is not comparable.

- **A script that asks another system makes a message not comparable.** What `httpFetch`, `dbQuery`, `routeMessage`, `getResource` or a collection gave is not stored with a message. Save a test case for those, which says what they give. The same goes for a script that reads the HTTP status or headers of an answer.
- **Changed connector settings and queue modes are named, and not tested.** A new address, a changed login or a switched off queue shows only when the channel is deployed. The variables that the source's settings name, such as for the status of an HTTP answer, are compared.
- **The channel has to keep its messages.** With a storage mode that does not store the source's raw message and source map, there is nothing to run.
- **The page also says when the deployed channel gives something else now than what is stored.** The message may have gone through an earlier version, or a map has changed since. For a message that is not comparable it says nothing about that.

It needs `channels:write` and `messages:read` on the channel. What the channel uses of the configuration map and the global map is read only for someone who may read those (`config_map:read`, `global_map:read`).

Over the API, `POST /api/v1/channels/<id>/replay` takes `{ "last": 50 }` or `{ "messageIds": [812, 815] }`, 100 at most. For each message the answer has the `verdict`, the `reasons` and where it `differs`, but not what the message holds. `settingsChanged` has the numbers of the destinations whose connector settings or queue mode changed, and 0 for the source. A request ends within about 50 seconds; ask again for those that are `NOT_RUN`. `POST /api/v1/channels/<id>/replay/<messageId>` gives all that came out of both versions for one message.

The audit log records which messages were read, and how many came out the same (`MESSAGES_REPLAYED`). The maps that you may read are recorded as read too.

## Try a case

`POST /api/v1/channels/<id>/test-cases/try` runs a case that need not be saved. It needs the permission `channels:write`. [Scripting the REST API](../ops/api-automation.md#get-a-token) shows how to get a token.

```json
{
  "version": "SAVED",
  "case": {
    "input": "MSH|^~\\&|LAB|HOSP|EHR|HOSP|20261201||ADT^A01|MSG1|P|2.5\rPID|1||MRN7\r",
    "time": "2026-12-01T10:00:00Z",
    "maps": { "configuration": { "lab.facility": "NORTH" } },
    "answers": [{ "metaDataId": 1, "status": "SENT", "content": "MSA|AA|MSG1" }],
    "calls": [{ "at": 0, "kind": "getResource", "target": "codes", "result": "F=Female" }]
  },
  "expected": {
    "outcome": "PROCESSED",
    "destinations": [{ "metaDataId": 1, "status": "SENT", "variables": { "mrn": "MRN7" } }]
  }
}
```

`version` is `SAVED`, the channel as it was last saved, or `DEPLOYED`, as it was last deployed. The answer has the `result`, and when the request says what is `expected`, a `verdict` and the `differences`.

## What a case holds

A test reads nothing live, so it gives the same result for everyone and at any time. What the channel would find outside itself is in the case.

| Field | Holds | Left out |
|---|---|---|
| `input` | The message, up to 512 KB. A batch is not split. | It is required |
| `time` | The time the channel's clocks show, with an offset. They stand still, so a script that waits in a loop runs into its time limit. | It is required |
| `sourceMap` | The values the source gives with the message, such as a file's name | Empty |
| `maps` | `global`, `globalChannel` and `configuration`. Configuration values go by `category.name`. | Empty |
| `answers` | What a destination's partner answers, by the destination's number: `SENT` with its `content`, and for a script that reads them its `statusCode` and `headers`, or `ERROR` with an `error` and perhaps the `content` that refuses. `"final": true` is a refusal that no queue sends again. | Sent, with an empty answer |
| `calls` | What `httpFetch`, `dbQuery`, `routeMessage`, `getResource` or a collection gives a script: a `result`, or an `error` | The call fails in the script |

A call is found by three fields:

- **`at`**: the number of the destination whose script makes it, 0 for a script of the source or the channel, or `"DEPLOY"` for a deploy script.
- **`kind`**: `httpFetch`, `dbQuery`, `routeMessage`, `getResource`, `collectionStore`, `collectionFind`, `collectionUpdate` or `collectionDelete`.
- **`target`**: the name of the data source, channel, resource or collection. For `httpFetch` it is the method and the URL, such as `GET https://api.example.com/patients/7`. A header in its `result` is a text, or a list for one that comes more than once.

Each answer is used once, so give one for each time a script makes the call. The answer for a resource is used every time.

The deploy scripts of the server and of the channel run first, because channels fill lookup tables there. The case's map values go in after them.

## Say what you expect

`expected` holds only what is to be checked, and at least one thing:

| Field | Compared with |
|---|---|
| `outcome` | `PROCESSED`, `FILTERED` or `ERROR` |
| `reply` | The `status` and the `response` that the sender gets |
| `destinations` | By `metaDataId`: the `status`, the `content` it is handed, the `response`, and any of its `variables` |
| `metadata` | The metadata columns that are named |

Text has to be exactly the same. The clock stands still at the case's time and chance is the same each time, so a timestamp or a new id is too. `null` says that there is nothing. A destination that the channel does not have is always a difference.

| Verdict | Means |
|---|---|
| `PASSED` | Nothing differs, and the case lacks nothing |
| `FAILED` | Something differs. `differences` says what |
| `INCOMPLETE` | Nothing differs, but `missing` names something, so it proves nothing. Add it to the case |
| `NOT_RUN` | The test was not run to its end |

## Save cases

| Request | Does | Permission |
|---|---|---|
| `GET /api/v1/channels/<id>/test-cases` | Lists the names | `channels:read` |
| `GET /api/v1/channels/<id>/test-cases/<caseId>` | Reads one | `channels:read` |
| `POST /api/v1/channels/<id>/test-cases` | Saves a new one: `name`, `description`, `case`, `expected`, and `"madeUp": true` | `channels:write` |
| `PUT /api/v1/channels/<id>/test-cases/<caseId>` | Replaces one, with the `revision` that you read | `channels:write` |
| `DELETE /api/v1/channels/<id>/test-cases/<caseId>` | Deletes one | `channels:write` |

**Never save a real patient's data in a case.** Everyone who can read the channel can read its cases, and they go into its exports. `madeUp` is your word that the case holds none, and the audit log records who gave it (`CHANNEL_TEST_CASE_SAVED`).

The same goes for a password or a key from the configuration map: a case shows it to everyone who can read the channel, so give a made-up value in its place.

A channel can have 200 cases, each with a name of its own, and 5 MB of them together. A deleted channel keeps its cases, and has them again when an import brings it back. A case is no part of the channel's revisions, because it changes nothing that is deployed. Cases go with the channel into a clone, an export and a server backup. An import over a channel puts the file's cases in place of the stored ones. A file without a list of cases, such as one from an older version, leaves them alone. A case that the import cannot read is left out, and the import says so.

## Run the saved cases

`POST /api/v1/channels/<id>/test-cases/run` needs `channels:write` or `channels:deploy`.

```json
{ "version": "SAVED", "ids": ["5f3c2a10-6f0e-4a57-9a53-0d1f3b8f7c11"] }
```

Without `ids` it runs all of them. `passed` is true when there was at least one case and each of them passed. For each case the answer has the verdict, how much is `missing`, where the result differs and the first 1,000 characters of its `error`, but not the messages. An error is written by the channel's script, so it can quote the case. Try the case to see everything.

A run ends within about 50 seconds, and starts no case after 35. The ones it did not reach are `NOT_RUN`; run them by their ids.

### In a CI job

With `?format=junit` the answer is a JUnit report, which most CI servers read. Its status is 200 when every case passed, and 422 when one did not or when the channel has no case, so the step fails:

```bash
curl -sS --fail-with-body -o channel-tests.xml -H "Authorization: Bearer $GALVANIGRAPH_TOKEN" \
  -H 'Content-Type: application/json' -d '{ "version": "SAVED" }' \
  "$GALVANIGRAPH_URL/api/v1/channels/$CHANNEL_ID/test-cases/run?format=junit"
```

A case that is `FAILED` or `INCOMPLETE` is a failure in the report, and one that is `NOT_RUN` an error. The report has the names, where the result differs and the errors, and not the messages. When the run itself is refused, such as for a wrong token or a channel that is not deployed, the answer is the usual JSON with its own status, so the file holds that. A CI step that reads the report has to run after a failure too, such as with `if: always()` on GitHub Actions.

When the cases need more than about 35 seconds together, those that were not reached are errors. Run them in several requests, each with its `ids`.

To test a change before it goes live, import the channel on a test server, run the cases there, and deploy only when they pass. An API key with `channels:deploy` can run the cases and deploy, and a job that also imports needs `channels:write`: [Scripting the REST API](../ops/api-automation.md#run-its-test-cases).

## Read the result

| Field | Says |
|---|---|
| `outcome` | `PROCESSED`, `FILTERED` or `ERROR`, as the message would end. `NOT_RUN` when the test could not be run to its end, with the reason in `error`. |
| `reply` | What the sender is told |
| `destinations` | For each destination its status, the content it was handed, the variables its settings name (`null` when the settings cannot be read), the response after its response transformer, and its error. `NOT_ROUTED` is one that is switched off or that a script left out. |
| `metadata` | The metadata columns |
| `calls`, `logs` | What the scripts asked for and logged |
| `missing` | What the case does not give: `answers`, the destinations that were sent to and got an empty answer, the calls that failed for want of an answer, and the entries of the server's configuration map that a script, a template or a setting of the channel names, whether or not this message needs them. **When it names anything, the result may not be what the channel would do.** |
| `timeZone` | The server's zone, which a script that reads local time depends on |

## What a test does not show

- **The connectors do not run,** and their settings are not checked. `SENT` means that the content was handed to the connector. A wrong address, a refused login, a character the connector's charset does not have or the end bytes of an MLLP frame in the text shows only when the channel is deployed. The script of a JavaScript destination does run; that of a JavaScript source does not.
- **Some of what is missing is not named.** A value of `sourceMap`, `global` or `globalChannel` that the case leaves out reads as missing in the script, as on a server that has just started, and the result does not say so. Nor does it name a configuration entry whose name a script puts together.
- **A queue sends once.** A destination that queues is sent once after the sender's answer. One whose partner fails stays `QUEUED`.
- **Limits.** A test ends after 15 seconds, and a script in it after 5 seconds, or sooner when the channel's own limit is shorter. A test that takes too much memory, makes more than 1,000 calls or gives a result of more than 10 MB is `NOT_RUN`. The server runs one test at a time; others wait up to 30 seconds and are then refused with 409.

The result of a test, and the input of a case that is only tried, can be PHI. The server neither stores nor logs them. The audit log records who tested which channel, the outcome and counts (`CHANNEL_TEST_RUN`).
