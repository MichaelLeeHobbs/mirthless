# An HL7 header without the escape character is repaired

A message whose header is `MSH|^~&|` is now read as `MSH|^~\&|`, as in Mirth (#856, D-617). A component with `&` in it is taken apart, so `PID.3.4.1` of `HOSP&1.2.3&ISO` is `HOSP`. A script or rule that compared it with the whole text needs `getRaw('PID.3.4')`. A message that a script changes goes out with the repaired header.
