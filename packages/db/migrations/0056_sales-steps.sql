ALTER TABLE "developers" ADD COLUMN "is_sales_limit_by_hand" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "raised_limit_from" integer;