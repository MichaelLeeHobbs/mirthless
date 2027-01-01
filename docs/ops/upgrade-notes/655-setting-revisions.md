# A setting changed by two people is no longer overwritten (#655)

- **A migration** adds a `revision` to `system_settings`. Every stored setting starts at 1.
- **The Settings page and the Data Pruner's form refuse a save when somebody else changed the same setting** after the page read it. The page keeps what was typed and shows the value that is stored now. Nothing of that save is stored, also when it changed other settings. The pruner's two settings are saved apart from the others on the Settings page, as before.
- **Over the API the check is optional.** `GET /api/v1/settings` gives each setting's `revision`. Send it back with the setting in `PUT /api/v1/settings/:key` or `PUT /api/v1/settings/bulk` and the answer is a 409 when it is outdated. Use 0 for a setting that is not stored yet. Without it, a save overwrites as before.
- **`PUT /api/v1/admin/prune/schedule` takes `enabled`, `cronExpression` or both**, and leaves what you don't send as it is. Its `revisions` object takes the revision of each field you send (one of a field you don't send is a 400), and the answers of the GET and the PUT hold them.
