# Scripting the REST API

GalvaniGraph has no command-line client (D-280). Scripts and CI jobs call the REST API directly. The full API is described at `/api-docs` on a running server. These recipes cover the usual pipeline: export a channel, commit it, then import and deploy it on another server.

Every response has the shape `{ "success": true, "data": ... }` or `{ "success": false, "error": { "code", "message" } }`, and a failure has a non-2xx status. The exceptions are the downloads and the [JUnit report](#run-its-test-cases) of a channel's test cases. Use `curl --fail-with-body` so a failed call fails the script and still prints the error.

## Get a token

A script uses an API key. Issue one on the API keys page (Administration, **New key**) as someone who holds `api_keys:manage`. These recipes need `channels:read` (export, status), `channels:write` (import) and `channels:deploy` (redeploy). A key holds its permissions on every channel or on chosen channel groups, always has an end time, and can hold only what its issuer holds until then. The token is shown once; keep it in the CI system's secret store. [Access control](../user/access-control.md#api-keys) has the limits and what stops a key.

```bash
export GALVANIGRAPH_URL=https://galvanigraph.example.org
export GALVANIGRAPH_TOKEN="$CI_SECRET_GALVANIGRAPH_KEY"   # gf_<keyId>_<secret>
```

Every request sends it as `Authorization: Bearer $GALVANIGRAPH_TOKEN`. A key in a URL is refused.

A key can also be issued through the API, signed in as a person, since a key can never hold `api_keys:manage`. `groupIds` is `null` for every channel, or a list of channel group IDs:

```bash
ACCESS_TOKEN=$(curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/auth/login" \
  -H 'Content-Type: application/json' \
  -d "{\"username\":\"$GF_USER\",\"password\":\"$GF_PASSWORD\"}" | jq -r '.data.accessToken')
curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/api-keys" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"Channel pipeline","permissions":["channels:read","channels:write","channels:deploy"],"groupIds":null,"expiresAt":"2027-06-30T00:00:00Z"}' | jq -r '.data.token'
```

## Export a channel

```bash
curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/channels/$CHANNEL_ID/export" \
  -H "Authorization: Bearer $GALVANIGRAPH_TOKEN" | jq '.data' > channels/my-channel.json
```

`GET /api/v1/channels/export` exports every channel in the same format. For a repository that people read, [export them as files](channels-in-git.md), one per script. Those can be imported too.

## Import it on another server

The import body is the exported file plus `collisionMode`: `OVERWRITE` replaces a channel with the same ID, `SKIP` leaves it, `CREATE_NEW` imports a copy. A channel with the same ID that [was deleted](#a-channel-that-was-deleted) comes back, except with `CREATE_NEW`. New channels join the channel group named in an optional `groupId`, or Default when the caller can change every channel; a caller who can change channels in several groups but not all of them must name one. `OVERWRITE` needs `channels:write` on each channel it replaces; one outside the caller's scope is listed in `errors` and left as it was ([access control](../user/access-control.md)). Which credentials it keeps is [below](#credentials).

An export gives each destination its `id` and its number, `metaDataId` ([what the number is for](../user/connector-reference.md#every-destination)). `OVERWRITE`, and a restore that overwrites, finds the file's destinations in the channel by `id`; one whose id the channel does not have, by number and name together, if no other destination has that name. A destination it finds keeps the number it has on the server. The others are new: each keeps its number from the file if that is higher than any the channel has used, and gets the next one otherwise. The file's `nextMetaDataId` is the number that the channel's next destination gets, unless the server's own is higher, so a destination that is added here later does not get a number that was retired where the file comes from. The channel's destinations that the file does not have are removed. A channel is left as it was, and listed in `errors` with the reason, when:

- the file's numbers are not whole numbers from 1 to 2,000,000,000, or two destinations have the same number or the same id;
- a destination would get another number than it has in the file, and a script in the file mentions `destinationSet` or `metaDataId`. Code templates are not in the file and are not looked at;
- messages wait on the queue of a destination that was found by number and name, and the file has other settings for it.

Like a change in the editor, an import that gives a destination other settings sends what is queued for it or resent later to where those point.

```bash
jq '. + {collisionMode: "OVERWRITE"}' channels/my-channel.json | \
  curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/channels/import" \
    -H "Authorization: Bearer $GALVANIGRAPH_TOKEN" \
    -H 'Content-Type: application/json' --data-binary @-
```

With `"dryRun": true` in the body the server writes nothing, and answers what the import would do: the same counts, `errors` and `notices`, with a notice more for each credential that would change, and in `preview` what would be different in each channel ([how to read it](channels-in-git.md#see-what-an-import-would-change)). The body is refused when it has a field that the server does not know.

### Its test cases

A file from this version has the channel's [test cases](../user/channel-tests.md). An `OVERWRITE` puts them in place of the stored ones; a file without a `testCases` list leaves those alone, and an empty list removes them. A case that the import cannot read is left out and named in `notices`, and the channel is imported all the same. In an [archive of files](channels-in-git.md#import-from-a-repository) such a case is refused with the archive, as everything there that cannot be read.

### A channel that was deleted

A deleted channel stays in the database with its messages, its groups and its stored credentials. When the file has a channel whose ID a deleted one has:

- `SKIP` and `OVERWRITE`, and a backup restore with either, bring the deleted channel back under its ID and give it the file's settings, with `enabled` as the file says. The messages that were kept belong to it again, and from then on they are pruned by the settings in the file. Destinations and credentials are matched as in an `OVERWRITE`. It is not deployed. The answer counts it in `created` and names it in `notices`, with the number of messages not delivered yet, which are those not processed or waiting on a destination's queue. When DICOM images of messages that were purged were not all removed yet, it says so too: they stay in the storage folder. Once it is deployed and started, it goes on with those its destinations can still take, so look at them first if they may be too old to send. The Events page shows `CHANNEL_UNDELETED`.
- `CREATE_NEW` makes a new channel with an ID of its own and leaves the deleted one deleted.

Bringing a channel back needs `channels:write` on it, by the groups it was in, as replacing it does. Without that it is listed in `errors`, and `CREATE_NEW` is the way to import it. It stays in the groups it was in, and `groupId` is not for it: one that was in no group comes back in no group, which only someone with `channels:write` on every channel can do.

## Credentials

An export masks connector credentials, and so does a backup: where a connector setting named like a secret (a password, passphrase, private key, token, API key, `Authorization` or `Cookie` header, at any depth) has a value, the file has `__REDACTED__`. So it does for the user name and password in a setting named like a URL (`url`, `baseUrl`), for that URL's query parameters named like a secret, and for the lines so named, or unreadable, in headers saved as text. In a URL, a value that is only a `${name}` stays. A credential written into a script, a query, a message template or a test case, or under a name that does not say it is one, is not recognised and is exported as it is. An import never stores the mask itself:

- A new channel (`CREATE_NEW`, or an ID the server has never had) gets no credentials. Enter them in the editor before you deploy it.
- `OVERWRITE`, and a backup restore that overwrites, keeps a credential the target already has when the connector is the same one (the source, or the destination the import [found in the channel](#import-it-on-another-server); the credential kept is the one stored there now, whatever it was at export), has the same type, and nothing that decides where the credential goes or whose it is has changed: host, port, URL (with an HTTP source's path, an HTTP destination's query parameters and a FHIR destination's resource type), HTTP, FHIR and AMQP headers that are not secrets, brokers and client ID, virtual host, database and vendor, scheme, TLS settings and certificate checks, SFTP host key, user name, auth or SASL type, a Kafka destination's topic, and an AMQP destination's exchange and routing key. Queries, folders, file patterns, polling, timeouts, queue settings and scripts can change. A destination that is new to the channel gets no credential.
- When one of those changed, the connector loses all its masked credentials, and you must enter them again before you redeploy. Some connectors refuse to deploy without them. Others deploy: a database connector signs in with an empty password, and an HTTP destination sends without its `Authorization` header. A URL that held a credential is removed whole, so an HTTP or FHIR destination does not deploy until you enter it.
- The import's answer names in `notices` each connector that is left without a credential the file has a mask for, with the settings that miss one. Until you enter it, an export of the channel has the mask there too, so importing that file where the credential is known does not take it away. If the connector needs none, save that setting with an empty value, which ends the mask.
- `notices` also names each connector that had a credential here for which the file has neither a value nor a mask. The import removes it.
- `notices` also says when the file has a channel enabled that is disabled here, or the other way round: an overwrite leaves that as it is.
- A credential in the file in clear is stored as given. In an HTTP connector's `headers`, `parameters`, `basicAuth` or `auth`, or the `headers` of a FHIR or AMQP connector, it also counts as a change, so the connector's other masked credentials are dropped.

Settings are compared as saved. One that is missing on one side counts as changed, and a `${name}` is compared as text, so a channel whose hosts and user names are configuration map references keeps its credentials on every server it is promoted to.

A `${name}` that a message fills is compared as text too. A URL, query parameter, `Host` header, Kafka topic, or AMQP exchange, routing key or header that holds one is unchanged to an import whose scripts give it another value, so such a file can send the credential somewhere else. It gains the importer nothing: importing over a channel needs `channels:write` on it, which also shows its credentials, and a restore needs `system:restore`, which already replaces every channel's code.

Saving a channel that holds the mask, such as one read with a key that may not change it, is refused with a 400: the save would put the mask in place of the credential. The answer to a save, a new channel or a clone has its credentials masked; read the channel to see them.

The settings that may change for each connector type are in `packages/server/src/lib/stored-credentials.ts` (D-335).

## Change a channel

`PUT /api/v1/channels/$CHANNEL_ID` takes what to change, with the `revision` you read. What you leave out stays as it is: a field of the channel, a setting in `properties`, a script or a language in `scripts`. Null empties a script. `GET` shows the settings of `properties` beside the other fields, and `scripts` as a list: `PUT` ignores the first and refuses the second. A list is replaced as a whole, so send back the one `GET` returned with your changes:

- `destinations`: each needs its `id`, `name`, `connectorType` and `properties`. Any other setting you leave out stays as it is. For a new destination, send as `id` text of 1 to 64 characters that holds no UUID, such as `new-1`. The server gives it an id and a number, and the defaults for what you leave out: it is on, and has no queue. A destination that is not in the list is removed. An id the channel does not have is refused with 400: read the channel again.
- `filters` and `transformers`, with their rules and steps, and `metadataColumns`: give each one whole, as `GET` returns it, null included. Anything that is missing is refused with 400, but for the `name` of a rule or step and the `language` of one without a script: left out, it has no name and reads JAVASCRIPT. Send its `key` back too: 1 to 8 lower-case letters and digits, which exports know it by. A rule or step without one gets a new one, and runs the same. A filter or transformer names its destination by the destination's `id`, in `connectorId`; null is the source. With no `destinations` in the request, these are the stored ids. A `metaDataId` on a filter or transformer is refused with 400, and so is one for a destination the channel does not have.

`POST /api/v1/channels` numbers the destinations from 1 in the order given. A filter or transformer there may name its destination by an `id` you gave it, or by its number in `metaDataId`.

## Run its test cases

`POST /api/v1/channels/<id>/test-cases/run?format=junit` runs the channel's saved [test cases](../user/channel-tests.md#in-a-ci-job) and answers with a JUnit report: 200 when all of them passed, 422 when not. Run it between the import and the deploy, so that a channel whose tests fail is not deployed. The key needs `channels:deploy` or `channels:write`.

## Deploy it

Use `redeploy`. It deploys a channel that isn't deployed and applies the saved configuration to one that is, keeping its running or paused state. A plain `deploy` returns 409 for a channel that is already deployed.

```bash
curl -sS --fail-with-body -X POST "$GALVANIGRAPH_URL/api/v1/channels/$CHANNEL_ID/redeploy" \
  -H "Authorization: Bearer $GALVANIGRAPH_TOKEN"
```

The call returns once the channel is in its final state: the state it was in before, or its initial state if it wasn't deployed. `data.state` holds that state. If a script doesn't compile, or the channel should start and can't (a port in use, or the database of a DATABASE destination cannot be reached), the call returns an error status and the job fails. A source whose partner cannot be reached starts, and raises an alert ([every source](../user/connector-reference.md#every-source)). Most refusals leave the running version running. When the deploy script fails, the new version can't start, or the server fails at that point, the old version has already stopped and is not brought back: `error.message` says that the channel is now undeployed or stopped, and it receives nothing until you fix the cause and redeploy. You don't need to poll. `GET /api/v1/channels/$CHANNEL_ID/status` returns the current state if you want to print it.
