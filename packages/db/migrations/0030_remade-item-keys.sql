ALTER TABLE "items" ADD COLUMN "former_sealed_key" text;--> statement-breakpoint
ALTER TABLE "items" ADD COLUMN "remade_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "old_files" jsonb DEFAULT '[]'::jsonb NOT NULL;