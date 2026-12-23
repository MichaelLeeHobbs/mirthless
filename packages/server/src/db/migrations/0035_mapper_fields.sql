ALTER TABLE "transformer_steps" ADD COLUMN "target_map" varchar(30);--> statement-breakpoint
ALTER TABLE "transformer_steps" ADD COLUMN "replacements" jsonb;--> statement-breakpoint
ALTER TABLE "transformer_steps" DROP COLUMN "mapping";--> statement-breakpoint
-- What a restart deploys has the steps as they were read, so its steps get the same fields (D-328).
UPDATE "channel_deployments" SET "channel" = jsonb_set("channel", '{transformers}', (
  SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(t."value"->'steps') = 'array' THEN jsonb_set(t."value", '{steps}', (
    SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(s."value") = 'object' THEN (s."value" - 'mapping') || '{"targetMap": null, "replacements": null}'::jsonb ELSE s."value" END ORDER BY s."ordinality"), '[]'::jsonb)
    FROM jsonb_array_elements(t."value"->'steps') WITH ORDINALITY AS s
  )) ELSE t."value" END ORDER BY t."ordinality"), '[]'::jsonb)
  FROM jsonb_array_elements("channel"->'transformers') WITH ORDINALITY AS t
)) WHERE jsonb_typeof("channel"->'transformers') = 'array';
