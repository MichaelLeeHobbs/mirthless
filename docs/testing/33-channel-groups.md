# 33 — Channel Groups Manual Test Checklist

## Prerequisites
- Server running (`pnpm dev:server`)
- Web UI running (`pnpm dev:web`)
- Authenticated as admin user

## API Tests

### List Groups
- [ ] `GET /api/v1/channel-groups` returns empty array when no groups exist
- [ ] `GET /api/v1/channel-groups` returns groups with `memberCount` after creating groups

### Create Group
- [ ] `POST /api/v1/channel-groups` with `{ name, description }` returns 201
- [ ] Creating a group with duplicate name returns 409
- [ ] Creating a group with empty name returns 400

### Get Group by ID
- [ ] `GET /api/v1/channel-groups/:id` returns group detail with `channels` array
- [ ] Getting non-existent group returns 404

### Update Group
- [ ] `PUT /api/v1/channel-groups/:id` with correct `revision` succeeds
- [ ] Updating with stale `revision` returns 409 CONFLICT
- [ ] Updating non-existent group returns 404

### Delete Group
- [ ] `DELETE /api/v1/channel-groups/:id` returns 204 and cascades member removal
- [ ] Deleting non-existent group returns 404

### Member Management
- [ ] `PUT /api/v1/channels/:id/groups` with `{ "groupIds": [...] }` replaces the channel's groups and returns the new set
- [ ] `{ "groupIds": [] }` takes the channel out of every group
- [ ] An unknown group returns 404 naming it, and the channel keeps its old groups
- [ ] An unknown channel returns 404
- [ ] A repeated group ID or a non-UUID returns 400
- [ ] A viewer gets 403

## UI Tests

### Groups on the Dashboard

[`09-dashboard.md`](09-dashboard.md) covers the rest of the group menu, and moving channels between groups.

- [ ] Click "New Group" above the channel table: the New Group dialog opens, and Create stays disabled until there is a name
- [ ] Fill in a name and a description, click Create: the dialog closes and a message says the group was created
- [ ] Create a group with a name that is taken: the dialog stays open and shows the error
- [ ] Click the grouped view button: every group has a row with its name and how many of its channels are listed, the new one with `(0)`, and its description under the name when it has one
- [ ] Right-click a group's row, or click the button with three dots that shows when the pointer is on it: the group's menu opens
- [ ] In the new group's menu choose Edit, change the name and the description, click Save: the row shows both
- [ ] Edit the Default group: its name is locked and its description can be changed
- [ ] Open the menu of an empty group and choose Delete: the question names the group and says that it has no channels. Confirm: the row goes away
- [ ] Open the menu of a group with channels: Delete is disabled and says how many channels the group has
- [ ] Open the menu of the Default group: Delete is disabled and says "This group always stays"

### Permissions
- [ ] Viewer role reads the descriptions, and has neither New Group nor a group menu
- [ ] Viewer role cannot create or delete groups (403)
- [ ] Developer role can view groups
