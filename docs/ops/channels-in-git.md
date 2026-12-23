# Channels in Git

GalvaniGraph exports channels and code template libraries as files that Git can compare: a folder for each channel, with a file for each script and each test case. Nothing in them changes unless the channel does, so a commit shows what somebody changed and nothing else. The one exception is a script that saves channels over the API and leaves out the `key` of a rule or step: each such save gives it a new one.

An export is made over the REST API with an [API key](api-automation.md#get-a-token). There is no import of these files yet: keep the [JSON export](api-automation.md#export-a-channel) as well if you need to put a channel back. GalvaniGraph does not talk to a Git server itself; a scheduled job outside it does what is below.

## Export into a repository

The key needs `channels:read` and `code_templates:read`. Run this in the repository:

```bash
set -euo pipefail
api="$GALVANIGRAPH_URL/api/v1"
auth="Authorization: Bearer $GALVANIGRAPH_TOKEN"
work=$(mktemp -d)
trap 'rm -r -f "$work"' EXIT
fetch() { curl -sS --fail-with-body "$api/$1/export/files" -H "$auth" > "$work/$1.tar" || { cat "$work/$1.tar" >&2; return 1; }; }
fetch channels
fetch code-templates
rm -r -f channels libraries
tar -xf - < "$work/channels.tar"
tar -xf - < "$work/code-templates.tar"
git add channels libraries
git diff --cached --quiet || git commit -m "Channels of $(date -u +%Y-%m-%d)"
```

The two folders are removed first, because `tar` leaves the files of a channel that was deleted or renamed. The archives are fetched before that, so an export that fails leaves the repository as it was, and the script ends with the server's reason.

`GET /api/v1/channels/$CHANNEL_ID/export/files` exports one channel in the same way. A key for some channel groups exports the channels of those groups. It gets a 403 for the libraries when one of them also links to a channel outside its groups: the file would leave that link out, and look complete.

## What is in the files

```text
channels/
  .gitattributes
  adt-inbound-3f2a9c1e/
    channel.json
    scripts/preprocessor.js
    source/filter/only-a01.js
    source/transformer/map-patient.ts
    destinations/1/transformer/build-oru.js
    destinations/1/transformer/step-7be01c44.js
    destinations/1/response-transformer.js
    destinations/2/query.sql
    cases/admit-an-inpatient.json
libraries/
  .gitattributes
  hl7-helpers-91bd04c7/
    library.json
    format-name.js
```

- **`channel.json`** has every setting of the channel, under the names of the JSON export. Where a script would be, it says which file has it: `{ "file": "source/filter/only-a01.js" }`. A script that is empty has no file.
- **Text of several lines** that is not a script, such as a message template, is a list: `{ "lines": ["MSH|^~\\&|LAB\r", "PID|1\r"] }`. Each line has its own line end. An object of somebody's own that has only a key `lines` is written with `=lines`.
- **The number of a destination's folder** is its [`metaDataId`](../user/connector-reference.md#every-destination), which stays the same when it is renamed or moved.
- **A script has the name of its rule, step or template.** Without a name, or when two have the same, it has a key at the end that stays the same. A script connector's code is `script.js` or `script.ts`, and a database connector's queries are `query.sql`, `select-query.sql` and `update-query.sql`.
- **A [test case](../user/channel-tests.md) has a file in `cases/`** with the name of the case, and with a key at the end when two names give the same. `channel.json` lists them. Nothing in them is masked.
- **A channel's folder** has its name and the start of its ID. Renaming a channel moves its folder, which Git shows as a rename.
- **Each script file ends with one line end more than the script has,** so that an editor which adds one at the end changes nothing.

Groups, tags, dependencies, alerts, global scripts and the configuration map are not in these files. A [server backup](backup-restore.md) has them.

## Before you push

- **Credentials that GalvaniGraph recognises are `__REDACTED__`,** by the rules under [Credentials](api-automation.md#credentials). One that somebody wrote into a script, a query, a template, a test case, or a setting that does not look like a secret goes into the file as it is, and Git keeps it for good. Look through the first commit before you push it.
- **Scripts, templates and test cases can hold patient data** that somebody pasted in as an example. Treat the repository like the server.
- **Keep formatters away from both folders.** Prettier, or an `.editorconfig` that changes indents or trailing spaces, makes differences that are in no channel. The `.gitattributes` files keep Git from changing line ends; leave them in.
