# An Email source with `DELETE` removes an email that is not UTF-8 (D-700, #928)

Over IMAP such an email was marked read and left in the folder, with an ERROR in the log. It is now removed like any other, as it already was over POP3. While the channel holds the stored raw content, that content, written out in the `charset` of its source map, is the email byte for byte.

**A channel that stores no content (storage mode `METADATA` or `DISABLED`), or removes it once a message is done (Remove content on completion), keeps no copy of such an email.** Until now the one in the mailbox was the only one. To keep it, use `MARK_READ` or `MOVE`.

Those that were marked read earlier stay in the folder: the source reads unread emails only, so remove them there.
