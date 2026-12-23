# Channels in Git

GalvaniGraph exports channels and code template libraries as files that Git can compare: a folder for each channel, with a file for each script and each test case. Nothing in them changes unless the channel does, so a commit shows what somebody changed and nothing else. The one exception is a script that saves channels over the API and leaves out the `key` of a rule or step: each such save gives it a new one.

An export is made over the REST API with an [API key](api-automation.md#get-a-token). The files can be [imported](#import-from-a-repository) again. GalvaniGraph does not talk to a Git server itself; a scheduled job outside it does what is below.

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

## Import from a repository

The key needs `channels:write`. This sends what is committed, and not what is in the working folder:

```bash
set -euo pipefail
answer=$(git archive --format=tar HEAD channels | \
  curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/channels/import/files?collisionMode=OVERWRITE" \
    -H "Authorization: Bearer $GALVANIGRAPH_TOKEN" \
    -H 'Content-Type: application/x-tar' --data-binary @-) || { echo "$answer" >&2; exit 1; }
echo "$answer" | jq .data
echo "$answer" | jq -e '.data.errors == []' > /dev/null
```

The last line makes a job fail when a channel was not imported. Each channel is written by itself, so the server answers 200 when some of them were, and lists the others in `errors`.

For one channel, name its folder: `git archive --format=tar HEAD channels/adt-inbound-3f2a9c1e`. A tar that you make yourself works too, not compressed and up to 50 MB.

`collisionMode`, `groupId`, what happens to stored credentials and the answer are those of the [JSON import](api-automation.md#import-it-on-another-server). An import does not deploy a channel, and does not delete one that the archive lacks. An overwrite leaves the channel enabled or disabled, as it is here; a new channel, or a deleted one that comes back, is as its file says.

### See what an import would change

Add `dryRun=true` to the query of `import/files`, for channels or for libraries. (The JSON import has it in its body, and refuses it in the query.) The server does the import, takes it back, and answers what it did:

```bash
git archive --format=tar HEAD channels | \
  curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/channels/import/files?collisionMode=OVERWRITE&dryRun=true" \
    -H "Authorization: Bearer $GALVANIGRAPH_TOKEN" \
    -H 'Content-Type: application/x-tar' --data-binary @- | \
  jq '.data | {created, updated, errors, notices, files: [.preview.changes[] | {name, files: [.files[].path]}], onlyHere: .preview.onlyHere}'
```

- `created`, `updated`, `errors` and `notices` are those that the import would give, and `notices` also says what `preview` cannot show: a credential that would change, and a change to a channel that you may not read.
- `preview.changes` has each channel or library that would be different afterwards, with the files that differ, each with its text `before` and `after`. `null` means that there is no such file on that side. One that is replaced by the same is counted in `updated` and not listed here.
- `preview.onlyHere` lists what is on the server and not in the archive. An import leaves it alone.
- With `CREATE_NEW`, the ids of the copies are made up for the dry run. The import makes others.

A dry run does not say whether a channel would deploy. It shows only channels that the key may read, so give it `channels:read` too; for libraries it needs `code_templates:read`. It is not in the event log.

### Code template libraries

They have an import of their own, for a key with `code_templates:write` on every channel that they link to:

```bash
git archive --format=tar HEAD libraries | \
  curl -sS --fail-with-body "$GALVANIGRAPH_URL/api/v1/code-templates/import/files?collisionMode=OVERWRITE" \
    -H "Authorization: Bearer $GALVANIGRAPH_TOKEN" \
    -H 'Content-Type: application/x-tar' --data-binary @-
```

- All libraries of the archive are written, or none.
- `SKIP` leaves alone a library whose ID or name is here already. `OVERWRITE` makes it as the files say, its links to channels too. A library with the same name and another ID is replaced, and gets the ID of the file.
- A template that a library's files no longer have is removed from it, and `notices` names it. So is one that has moved to another library, since a channel can link to the first only, and one whose ID is another in the file, as in a library that was replaced by its name. That needs `code_templates:delete` as well; a key without it gets a 403, and nothing is written.
- An API key cannot take channels out of a library's links: that needs `code_templates:write` [with no end time](../user/access-control.md#role-and-permission-matrix), and a key always has one. The whole archive gets a 403. Change the links in the UI first, or import as a person.
- A function that does not compile refuses the import.
- Running channels use the new templates from their next deploy.

### When an import is refused

The server reads the whole archive before it writes anything. It refuses it, and names the file, when the result would not be what the files say:

| It says | What to do |
|---|---|
| A file is named in the JSON, and is not in the archive | Bring the file back, or correct its path in `channel.json` |
| Nothing names a file | A new script also needs its rule or step in `channel.json`. Remove a file that is left over |
| Two folders have the same channel or library id | After a rename, delete the old folder. For a copy, give it a new id, and a new one to each destination or template |
| A field that this server does not know | Correct its name, or update the server |
| A mark of a merge conflict | Finish the merge |

To add a rule or step by hand, write it in `channel.json` like the others, without its `key`: the server gives it one. A script can also stay in the JSON as text. `.md` files are ignored, so notes can lie beside a channel.

## Before you push

- **Credentials that GalvaniGraph recognises are `__REDACTED__`,** by the rules under [Credentials](api-automation.md#credentials). One that somebody wrote into a script, a query, a template, a test case, or a setting that does not look like a secret goes into the file as it is, and Git keeps it for good. Look through the first commit before you push it.
- **Scripts, templates and test cases can hold patient data** that somebody pasted in as an example. Treat the repository like the server.
- **Keep formatters away from both folders.** Prettier, or an `.editorconfig` that changes indents or trailing spaces, makes differences that are in no channel. The `.gitattributes` files keep Git from changing line ends; leave them in.
