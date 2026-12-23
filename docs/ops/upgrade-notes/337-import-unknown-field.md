# A channel import refuses a field it does not know (#337, D-625)

`POST /api/v1/channels/import` answers 400 for a field beside `version`, `exportedAt`, `channels`, `collisionMode`, `groupId` and `dryRun`. It ignored one before, and a misspelt `dryRun` would then have imported the channels. Fields inside a channel are read as before.
