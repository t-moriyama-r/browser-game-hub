ALTER TABLE "items" ADD COLUMN "sealed_key" text;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "locked_at" timestamp with time zone;