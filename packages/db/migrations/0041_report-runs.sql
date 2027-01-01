ALTER TABLE "file_watches" ADD COLUMN "runs" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "file_watches" ADD COLUMN "next_run_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "unproven" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "file_watches_next_run_at_index" ON "file_watches" USING btree ("next_run_at");