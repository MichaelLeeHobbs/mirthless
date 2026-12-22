# 53 — Context Menus Manual Test Checklist

## Dashboard Channel Context Menu
- [ ] Right-click a channel row → context menu appears at cursor position
- [ ] Menu shows the channel name as a header
- [ ] "Edit" navigates to the channel editor
- [ ] "Messages" navigates to the message browser
- [ ] No "Statistics" item (stats are dashboard columns now)
- [ ] "Enable"/"Disable" reflects and toggles the channel's enabled flag
- [ ] Deployment actions are state-aware:
  - [ ] Undeployed → "Deploy" shown
  - [ ] Stopped → "Start" and "Undeploy" shown
  - [ ] Started → "Pause" and "Stop" shown
  - [ ] Paused → "Resume" and "Stop" shown
- [ ] "Send Message" shown only when the channel is STARTED
- [ ] "Change Group", "Clone", "Export", "Delete" present
- [ ] Apart from "Edit", "Messages" and "Export", an item is there only for someone who can do that with this channel
- [ ] Clicking outside the menu closes it
- [ ] Menu disappears after an action is selected

## Dashboard Group Context Menu (grouped view)
- [ ] Right-click a group header → **group** context menu appears (not the channel menu)
- [ ] Menu shows the group name as a header
- [ ] "Deploy all" / "Start all" / "Stop all" / "Undeploy all" act only on applicable channels that the person can deploy; a toast says what was done, or what failed
- [ ] "Edit" opens the group's name and description, for someone who can change channels on every channel
- [ ] "Delete" opens the delete confirmation, for the same people
- [ ] A viewer has no group menu, by right-click or the kebab
- [ ] Right-clicking the "Ungrouped" section header does NOT open a group menu
- [ ] The hover kebab (⋮) on a group header opens the same group menu
