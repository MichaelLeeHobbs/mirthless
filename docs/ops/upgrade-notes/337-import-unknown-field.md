# A channel import refuses a field it does not know (#337, D-625)

`POST /api/v1/channels/import` answers 400 for a field beside `version`, `exportedAt`, `channels`, `collisionMode`, `groupId` and `dryRun`, and for any parameter in the query. It ignored them before, and a misspelt `dryRun` would then have imported the channels. Fields inside a channel are read as before. A server backup sent here is refused for its other sections: send its `version`, `exportedAt` and `channels` alone, as the import on the Channels page does with any file, or restore it as a backup.

`POST /api/v1/channels/import/mirth` and its `/preview` refuse one too: they take `xml`, `collisionMode`, `dryRun` and `groupId`.
