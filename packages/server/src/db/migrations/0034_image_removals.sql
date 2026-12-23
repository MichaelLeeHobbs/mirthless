CREATE TABLE "image_removals" (
	"channel_id" uuid NOT NULL,
	"message_id" bigint,
	"correlation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"looked_at" timestamp with time zone,
	"missing_since" timestamp with time zone,
	"removing" boolean DEFAULT false NOT NULL,
	CONSTRAINT "image_removals_channel_message_key" UNIQUE NULLS NOT DISTINCT("channel_id","message_id")
);
