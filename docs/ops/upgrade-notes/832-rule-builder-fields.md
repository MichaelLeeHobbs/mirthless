# Rule Builder rules read an HL7 field as a Mapper step does

A Rule Builder filter rule on an HL7 v2 field now leaves out the spaces around the text, goes on to the next repetition or segment when the first is empty, and reads a component with its subcomponents (#832, D-524). `LAB ` in MSH-3 now equals `LAB`. A rule on `PID.3.4` that compares with `HOSP` no longer matches `HOSP&1.2&ISO`: make its field `PID.3.4.1`.
