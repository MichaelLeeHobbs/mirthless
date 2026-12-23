# Testing a whole channel

A test runs one message through a whole channel, from its preprocessor to the answer its sender gets, and shows what each destination would be sent. It sends nothing to any system, and stores no message, queue entry or file.

Save the tests with the channel as cases, and run them after each change. For now that goes over the API; the channel editor comes next ([#345](https://github.com/MichaelLeeHobbs/mirthless/issues/345)). To try a single script, use **Run** in the script editor.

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
| `answers` | What a destination's partner answers, by the destination's number: `SENT` with its `content`, or `ERROR` with an `error` and perhaps the `content` that refuses. `"final": true` is a refusal that no queue sends again. | Sent, with an empty answer |
| `calls` | What `httpFetch`, `dbQuery`, `routeMessage`, `getResource` or a collection gives a script: a `result`, or an `error` | The call fails in the script |

A call is found by three fields:

- **`at`**: the number of the destination whose script makes it, 0 for a script of the source or the channel, or `"DEPLOY"` for a deploy script.
- **`kind`**: `httpFetch`, `dbQuery`, `routeMessage`, `getResource`, `collectionStore`, `collectionFind`, `collectionUpdate` or `collectionDelete`.
- **`target`**: the name of the data source, channel, resource or collection. For `httpFetch` it is the method and the URL, such as `GET https://api.example.com/patients/7`.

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
