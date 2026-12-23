# 08 — Advanced Tab

## Prerequisites
- Logged in as admin
- At least one channel created

## Message Storage

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 1 | Default storage mode | Go to Advanced tab | DEVELOPMENT selected | |
| 2 | Change to Production | Select PRODUCTION radio | Radio updates | |
| 3 | All modes available | View radio group | DEVELOPMENT, PRODUCTION, RAW, METADATA, DISABLED shown | |
| 4 | Encrypt data | Toggle on | Switch turns on | |
| 5 | Remove content on completion | Toggle on | Switch turns on | |
| 6 | Remove attachments on completion | Toggle on | Switch turns on | |
| 7 | Save storage settings | Save, reload, go to Advanced | Settings persisted | |

## Pruning

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 8 | Pruning disabled by default | Go to Advanced tab | Pruning switch is off, no sub-fields shown | |
| 9 | Enable pruning | Toggle pruning on | Max age and archive fields appear | |
| 10 | Set max age | Enter 30 | Value updates | |
| 11 | Enable archive | Toggle archive on | Switch turns on | |
| 12 | Disable pruning hides fields | Toggle pruning off | Max age and archive fields hidden | |
| 13 | Save pruning | Enable pruning, set 60 days, enable archive, save | Settings persisted after reload | |

## Custom Metadata Columns

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 14 | Empty state | Open the Settings tab, then Metadata Columns | The text about what they are, and Add column | |
| 15 | Add column | Click Add column | New row with an empty name, type Text, no variable, and what is missing said below the fields | |
| 16 | Set column name | Type "MRN" | The remark below the name goes away | |
| 17 | All types | Open Type | Text, Number, True or false, Timestamp | |
| 18 | Variable written as `${mrn}` | Type it as the variable | "Write the name alone: mrn" below the field | |
| 19 | Remove column | Click delete on the first row | That row is gone, the others stay | |
| 20 | Save metadata columns | Add 2 columns with names, save, reload | Both are there, in the order of their names | |
| 21 | A name missing or used twice | Leave a name empty, save | Not saved, and the Settings tab shows which column | |
| 22 | Encrypted channel | Turn on Encrypt data, add a column | A warning that the values are stored as readable text | |
