DROP INDEX "guide_addresses_game_id_index";--> statement-breakpoint
ALTER TABLE "guide_addresses" ADD COLUMN "kind" text DEFAULT 'guide' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "guide_addresses_game_id_kind_index" ON "guide_addresses" USING btree ("game_id","kind") WHERE "guide_addresses"."retired_at" is null;