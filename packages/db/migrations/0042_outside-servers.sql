ALTER TABLE "item_reports" ADD COLUMN "answer_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "outside" jsonb;