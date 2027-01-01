# 17 — Settings

## Prerequisites
- Logged in as admin
- Default settings seeded (via db:seed)

## Sections

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 1 | One page, a section per topic | Navigate to Settings page | General, Email, Data pruning, Server log, Audit log and Maintenance one under the other, in that order, with no tabs | |
| 2 | Section heading | Look at any section | Its name, and one line that says what it is for | |
| 3 | A setting without a description here | Save a setting with a key of your own through `PUT /api/v1/settings/bulk` → reload the page | It is in an Other section at the end | |

## Setting Display

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 4 | Setting name and key | View a setting | A name in words, and the key below it in monospace font. The type is not shown | |
| 5 | Setting description | View a setting | A description between the name and the key | |

## Type-Aware Inputs

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 6 | String input | View Server name | Text input field rendered | |
| 7 | Number input | View Port in the Email section | Number input field rendered | |
| 8 | Boolean input | View Use TLS | Switch toggle rendered | |
| 9 | Password input | View Password in the Email section | An empty password field that says "Not set", or "Saved. Type to replace." once one is stored. The eye button shows only what is being typed | |
| 10 | JSON input | Save a setting of type `json` through `PUT /api/v1/settings/bulk` (no seeded setting has that type) → reload the page | Multiline text field with monospace font rendered, in the Other section | |

## Edit & Save

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 11 | Nothing to save at first | Navigate to Settings, don't change anything | No Save button on the page | |
| 12 | Edit shows the save bar | Change a setting value | The setting is marked Edited, and a bar at the bottom says "1 unsaved change", with Discard and Save changes | |
| 13 | Bulk save | Change multiple settings → click Save changes, or press Ctrl+S | All changes saved. When only the data pruner's part fails, the message says that the others were saved, and only the pruner's stays marked Edited | |
| 14 | Success message | Save settings | "Setting saved", or "3 settings saved" for three, and the bar goes away | |
| 15 | Persistence | Save changes → reload page | Values match what was saved | |
| 16 | Invalid value | Enter 70000 as the Port | The field says what is wrong, the bar says "Fix the highlighted value to save", and Save changes is disabled | |
| 17 | Discard | Change a value → click Discard | The saved value is back, and the bar goes away | |
| 18 | Value put back by hand | Change a value, then change it back to original | The bar goes away (if there are no other changes) | |
| 18a | Two people change one setting *(automated: edit-revisions.itest.ts, unsaved-edits.test.tsx, settings.spec.ts)* | Open the page in two browsers, save another Server name in one, then type one and save in the other | The second save says that the setting was modified by another user. What was typed stays, with the value stored now below it, and saving again is refused until Use stored value or Discard is clicked | |
| 19 | Leaving with changes | Change a value → open another page from the sidebar | A dialog asks whether to leave. Stay keeps the change | |

## Reading Without Changing

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 20 | Read-only role | Sign in as a user whose role has `settings:read` but not `settings:write` (a role you make for this: of the built-in ones, only admin reads settings) | The page says it is read-only, and every field is disabled | |

## Empty State

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 21 | No settings at all | On a database made for this test only, delete every setting through `DELETE /api/v1/settings/:key` → open the page | "No settings yet", with what to do about it. A section with no settings is not shown at all | |
