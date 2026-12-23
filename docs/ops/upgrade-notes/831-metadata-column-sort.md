# The message list sorts and searches by a metadata column (#831)

`GET /api/v1/channels/:id/messages` takes `sortMetaDataColumn`, the name of a custom metadata column, in place of `sort`. `sort=status` is gone and is answered with 400: it never sorted by status, as a message has one status for each of its connectors.

`metaDataValue`, in the list and in the export, now also finds a number written another way (`7.0` for 7), `TRUE` for a true value, and a value typed with spaces around it.
