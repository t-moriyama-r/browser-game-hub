ALTER TABLE "product_checks" ADD COLUMN "advice" text;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "by_person" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "may_keep" boolean DEFAULT false NOT NULL;