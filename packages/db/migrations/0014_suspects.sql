ALTER TABLE "product_checks" ADD COLUMN "suspects" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "cleared" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "screened" text;