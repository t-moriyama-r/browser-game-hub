ALTER TABLE "games" ADD COLUMN "plan_problem" jsonb;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "effect" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "confirmed_at" timestamp with time zone;