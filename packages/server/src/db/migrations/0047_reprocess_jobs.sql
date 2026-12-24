CREATE TABLE "reprocess_items" (
	"job_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"message_id" bigint NOT NULL,
	"original_id" bigint NOT NULL,
	"meta_data_id" integer,
	"state" text DEFAULT 'WAITING' NOT NULL,
	"new_message_id" bigint,
	"reason" text,
	CONSTRAINT "reprocess_items_job_id_position_pk" PRIMARY KEY("job_id","position")
);
--> statement-breakpoint
CREATE TABLE "reprocess_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"channel_id" uuid NOT NULL,
	"started_by" uuid NOT NULL,
	"destinations" integer[],
	"rate_per_minute" integer NOT NULL,
	"deployment" text NOT NULL,
	"state" text DEFAULT 'RUNNING' NOT NULL,
	"end_reason" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"progressed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "reprocess_items" ADD CONSTRAINT "reprocess_items_job_id_reprocess_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."reprocess_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reprocess_jobs" ADD CONSTRAINT "reprocess_jobs_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reprocess_items_original_idx" ON "reprocess_items" USING btree ("job_id","original_id");--> statement-breakpoint
CREATE INDEX "reprocess_items_waiting_idx" ON "reprocess_items" USING btree ("job_id","position") WHERE state = 'WAITING';--> statement-breakpoint
CREATE UNIQUE INDEX "reprocess_jobs_one_running_idx" ON "reprocess_jobs" USING btree ("channel_id") WHERE state = 'RUNNING';--> statement-breakpoint
CREATE INDEX "reprocess_jobs_channel_idx" ON "reprocess_jobs" USING btree ("channel_id","started_at");--> statement-breakpoint
CREATE INDEX "messages_original_idx" ON "messages" USING btree ("channel_id","original_message_id") WHERE original_message_id IS NOT NULL;