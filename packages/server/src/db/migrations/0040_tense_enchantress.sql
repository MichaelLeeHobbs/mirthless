-- Two saves close together could each keep the second one's revision (D-626). Both rows hold the same channel.
DELETE FROM "channel_revisions" "old" USING "channel_revisions" "new"
WHERE "old"."channel_id" = "new"."channel_id" AND "old"."revision" = "new"."revision"
  AND ("old"."created_at", "old"."id") < ("new"."created_at", "new"."id");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_revisions_channel_revision_idx" ON "channel_revisions" USING btree ("channel_id","revision");
