CREATE TABLE "guide_addresses" (
	"token" text PRIMARY KEY NOT NULL,
	"game_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "guide_addresses" ADD CONSTRAINT "guide_addresses_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "guide_addresses_game_id_index" ON "guide_addresses" USING btree ("game_id") WHERE "guide_addresses"."retired_at" is null;