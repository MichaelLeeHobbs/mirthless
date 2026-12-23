# Filter rules and transformer steps have a key (#337, D-621)

Each filter rule and transformer step has a `key` in the answers of the channel API, in exports and in backups. Migration `0038` gives one to each that is stored.

- **API clients:** send the `key` back when you change a channel. Without it the rule or step gets a new one, which changes nothing in how the channel runs.
- **Exports:** a channel also has `nextMetaDataId`, the number its next destination gets. An import takes it when it is higher than the server's own. Files without either import as before.
