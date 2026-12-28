CREATE TABLE "sale_countries" (
	"code" text PRIMARY KEY NOT NULL,
	"sells" boolean NOT NULL,
	"sells_gacha" boolean NOT NULL,
	"conditions" text DEFAULT '' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sale_countries_code_check" CHECK ("sale_countries"."code" ~ '^[A-Z]{2}$'),
	CONSTRAINT "sale_countries_gacha_check" CHECK ("sale_countries"."sells" or not "sale_countries"."sells_gacha")
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "country" text;--> statement-breakpoint
-- 最初は日本から売る。ほかの国は、決まりを確かめてから運営の画面で開ける。
INSERT INTO "sale_countries" ("code", "sells", "sells_gacha", "conditions") VALUES
  ('JP', true, true, '18歳未満に売らない。ガチャは、引く前に割合を見せる');
