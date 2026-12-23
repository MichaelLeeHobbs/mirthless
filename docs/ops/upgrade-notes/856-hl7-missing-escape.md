# An HL7 header without the escape character is repaired

A message whose header is `MSH|^~&|` is now read as `MSH|^~\&|`, as in Mirth (#856, D-617). A component with `&` in it is taken apart, so `PID.3.4.1` of `HOSP&1.2.3&ISO` is `HOSP`. A script or rule that compared it with the whole text needs `getRaw('PID.3.4')`. `getText` now decodes the escapes in such a message, such as `\F\`, which were plain text before. A message that a script changes goes out with the repaired header. The ACK has it for every such message, where it had the sender's own.
