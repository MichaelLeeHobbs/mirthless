# 42 — Data Pruner Scheduling Manual Test Checklist

## Schedule Status
- [ ] GET /api/v1/admin/prune/schedule returns current status
- [ ] Status includes enabled, cronExpression, the revisions of both, lastRunAt, lastRunResult
- [ ] Requires settings:read permission
- [ ] Returns 401 without authentication

## Update Schedule
- [ ] PUT /api/v1/admin/prune/schedule updates the schedule
- [ ] Updates pruner.enabled and pruner.cron_expression settings, and leaves the one that is not sent as it is *(automated: edit-revisions.itest.ts)*
- [ ] A revision that is not the stored one is refused with 409, and changes nothing *(automated: edit-revisions.itest.ts)*
- [ ] Enabling schedule creates pg-boss cron job
- [ ] Disabling schedule removes pg-boss cron job *(automated: pruner-schedule.itest.ts)*
- [ ] When the queue refuses the change, the request fails and the settings stay as they were *(automated: pruner-schedule.itest.ts)*
- [ ] While the job queue is not running, turning the pruner on is refused with 503 and turning it off works *(automated: pruner-schedule.test.ts)*
- [ ] A time that the job queue cannot use returns 400 naming the field, and changes nothing *(automated: pruner-schedule.itest.ts)*
- [ ] The same settings saved over the settings API, or deleted there, change the job queue's schedule too *(automated: pruner-schedule.itest.ts)*
- [ ] The two events of a change name the user and the client address *(automated: pruner-schedule.itest.ts)*
- [ ] Requires settings:write permission

## Auto Pruning
- [ ] Scheduled job triggers DataPrunerService.pruneAll()
- [ ] A job that comes while the pruner is off prunes nothing *(automated: pruner-schedule.itest.ts)*
- [ ] A job that cannot read whether the pruner is on prunes nothing, and shows as a failed run *(automated: pruner-scheduler.service.test.ts)*
- [ ] Last run result is tracked in memory
- [ ] Status endpoint reflects last run after auto-prune

## Run Now
- [ ] POST /api/v1/admin/prune triggers immediate pruning
- [ ] Returns pruning result (channelsPruned, totalDeleted)
- [ ] Works regardless of schedule enabled/disabled state

## UI - Pruner Section
- [ ] Section appears on System Info page
- [ ] Toggle switch reflects enabled/disabled state
- [ ] Cron expression text field editable
- [ ] Save Schedule button persists changes
- [ ] An unsaved change stays when a run ends or the schedule is read again *(automated: pruner-schedule-form.test.tsx)*
- [ ] After somebody else changed the same field, the save is refused, what was typed stays, and the value stored now is shown *(automated: pruner-schedule-form.test.tsx)*
- [ ] Without `settings:read` the section names the permission and has no form
- [ ] Success alert shown after save
- [ ] Run Now button says what it deletes, and prunes once that is confirmed *(automated: PrunerSection.test.tsx)*
- [ ] Run result shown in info alert
- [ ] Last run info displayed when available
- [ ] Loading spinner during operations
- [ ] Error alerts shown on failure

## Server Startup
- [ ] Pruner scheduler initializes after pg-boss starts
- [ ] Reads pruner settings on startup
- [ ] Creates schedule if enabled
- [ ] Removes a schedule that is still there if disabled *(automated: pruner-schedule.itest.ts)*
- [ ] Logs scheduler status on startup
