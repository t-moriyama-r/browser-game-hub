ALTER TABLE "product_checks" ADD COLUMN "locked_files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "exposed" jsonb DEFAULT '[]'::jsonb NOT NULL;