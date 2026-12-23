# `getText` reads the HL7 line break

`getText` now gives a line feed for `\.br\`, which it gave as written before (#191, D-658). A script that replaces `\.br\` in what `getText` gave finds none any more, and can drop that step. One that needs the sequence itself reads it with `get` or `getRaw`: a script that copies a value with `set(path, getText(path))` now sends `\X0A\` where it sent `\.br\`.
