ALTER TABLE "channels" ADD COLUMN "source_pending_credentials" jsonb;--> statement-breakpoint
ALTER TABLE "channel_connectors" ADD COLUMN "pending_credentials" jsonb;