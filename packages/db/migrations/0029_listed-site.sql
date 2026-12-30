ALTER TABLE "games" ADD COLUMN "listed_site" jsonb;--> statement-breakpoint
-- もう止まっているゲームにも、次の回に印を付ける。
UPDATE "games" SET "sites_checked_at" = NULL WHERE "sales_stopped_by" = 'unsafe_site';
