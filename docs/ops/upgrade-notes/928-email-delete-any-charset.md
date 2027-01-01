# An Email source with `DELETE` removes an email that is not UTF-8 (D-700, #928)

Over IMAP such an email was marked read and left in the folder, with an ERROR in the log. It is now removed like any other, as it already was over POP3. Its stored raw content, written out in the `charset` of its source map, is the email byte for byte, in every storage mode that keeps the raw content.

If the mailbox is meant to keep such emails, use `MARK_READ` or `MOVE`. Those that were marked read earlier stay in the folder: the source reads unread emails only, so remove them there.
