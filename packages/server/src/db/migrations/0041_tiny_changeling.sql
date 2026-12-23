CREATE TABLE "alert_certificate_notices" (
	"alert_id" uuid NOT NULL,
	"certificate_id" uuid NOT NULL,
	"alert_revision" integer NOT NULL,
	"fingerprint" varchar(95) NOT NULL,
	"days" integer NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_certificate_notices_alert_id_certificate_id_pk" PRIMARY KEY("alert_id","certificate_id")
);
--> statement-breakpoint
ALTER TABLE "alert_deliveries" ALTER COLUMN "channel_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_certificate_notices" ADD CONSTRAINT "alert_certificate_notices_alert_id_alerts_id_fk" FOREIGN KEY ("alert_id") REFERENCES "public"."alerts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_certificate_notices" ADD CONSTRAINT "alert_certificate_notices_certificate_id_certificates_id_fk" FOREIGN KEY ("certificate_id") REFERENCES "public"."certificates"("id") ON DELETE cascade ON UPDATE no action;