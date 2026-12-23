CREATE TABLE "alert_certificate_notices" (
	"action_id" uuid NOT NULL,
	"certificate_id" uuid NOT NULL,
	"alert_revision" integer NOT NULL,
	"fingerprint" varchar(95) NOT NULL,
	"days" integer NOT NULL,
	"taken_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "alert_certificate_notices_action_id_certificate_id_pk" PRIMARY KEY("action_id","certificate_id")
);
--> statement-breakpoint
ALTER TABLE "alert_deliveries" ALTER COLUMN "channel_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_certificate_notices" ADD CONSTRAINT "alert_certificate_notices_action_id_alert_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."alert_actions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_certificate_notices" ADD CONSTRAINT "alert_certificate_notices_certificate_id_certificates_id_fk" FOREIGN KEY ("certificate_id") REFERENCES "public"."certificates"("id") ON DELETE cascade ON UPDATE no action;