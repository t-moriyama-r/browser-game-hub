ALTER TABLE "sample_runs" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
UPDATE "sample_runs" SET "paused_at" = "ran_at" WHERE NOT "works";
