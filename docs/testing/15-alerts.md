# 15 — Alerts

## Prerequisites
- Logged in as admin

## Alerts List

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 1 | Table displays alerts | Navigate to Alerts page | Table visible with columns: Name, Trigger Type, Channels, Actions, Enabled | |
| 2 | Trigger type chip | View alert row | Trigger type shown as outlined chip | |
| 3 | Channel count | View alert with assigned channels | Channel count column shows correct number | |
| 4 | Action count | View alert with actions | Action count column shows correct number | |
| 5 | Enabled chip | View alert row | Enabled status chip visible (clickable) | |
| 6 | Pagination | Create >10 alerts | Pagination controls appear and work | |
| 7 | Empty state | Delete all alerts | "No alerts" message or empty table displayed | |

## Create Alert

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 8 | Navigate to editor | Click "Create Alert" button | Navigates to alert editor page | |
| 9 | Fill name | Enter alert name in Name field | Field accepts input | |
| 10 | Name required | Leave name empty → click Create | Validation error shown | |
| 11 | Description optional | Leave description empty → submit | Alert creates successfully | |
| 12 | Click Create | Fill name → click Create | Alert created, redirected to list, alert visible | |

## Edit Alert

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 13 | Open editor | Click Edit (pencil icon) on alert row | Navigates to editor with form populated | |
| 14 | Form populated | Open edit for existing alert | Name, description, enabled, trigger, channels, actions all loaded | |
| 15 | Update fields | Change description → Save | Changes persisted, success message shown | |

## Enable/Disable

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 16 | Toggle via chip | Click Enabled chip on alert row | Status toggles (enabled ↔ disabled) | |
| 17 | Chip color updates | Toggle enabled | Chip color changes to reflect new status | |
| 17a | An open editor does not undo a toggle | Open the alert in one tab, toggle it in the list in another, then change the name in the first and save | Refused with a conflict message; the alert keeps what the toggle set | |

## Delete Alert

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 18 | Delete confirmation | Click Delete (trash icon) on alert row | Confirmation dialog appears ("Delete Alert") | |
| 19 | Cancel delete | Click Cancel in confirmation dialog | Alert retained in list | |
| 20 | Confirm delete | Click Delete in confirmation dialog | Alert removed from list | |

## Alert Editor Sections

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 21 | General section | View alert editor | Name, Description, Enabled switch visible | |
| 22 | Trigger section | View alert editor | Trigger type selector and type-specific config visible | |
| 23 | Channels section | View alert editor | Asks for every channel or chosen channels, and for which. An alert with chosen channels and none of them is not saved. A chosen channel that is deleted, or outside your access, is counted under the field and kept | |
| 24 | Actions section | View alert editor | Action type selector for adding actions | |

## A Certificate That Expires Soon

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 24a | The trigger explains itself | New alert, choose the trigger "A certificate expires soon" | A text says when it is sent and for which certificates. No re-alert interval, no max alerts, and a webhook has no "Also send when it is over" | |
| 24b | Sent once | Add a certificate with 5 days left, deploy a channel that uses it, save such an alert with an email action, restart the server twice | One email, which names the certificate, the days left, the time and the channel | |

## Unsaved Changes

| # | Scenario | Steps | Expected | Pass? |
|---|---|---|---|---|
| 25 | Navigate away warning | Edit form → click sidebar link | "Unsaved Changes" dialog appears | |
| 26 | Stay on page | Click Stay in dialog | Stays on editor with changes intact | |
| 27 | Leave page | Click Leave in dialog | Navigates away, changes discarded | |
| 28 | Leave during a save | On a slow connection, edit form → Save → at once click sidebar link | The dialog appears. Once the save has worked, the other page opens by itself; when it fails, Stay shows the edits and the error | |
