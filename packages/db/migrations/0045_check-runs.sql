CREATE TABLE "check_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game_id" uuid,
	"product_id" uuid,
	"kind" text NOT NULL,
	"content_hash" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"result" text,
	"is_ours" boolean DEFAULT false NOT NULL,
	"details" jsonb,
	"pictures" text,
	"shots" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lost_told_at" timestamp with time zone,
	CONSTRAINT "check_runs_finished_check" CHECK (("check_runs"."result" is null) = ("check_runs"."finished_at" is null))
);
--> statement-breakpoint
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "check_runs" ADD CONSTRAINT "check_runs_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "check_runs_product_id_started_at_index" ON "check_runs" USING btree ("product_id","started_at");--> statement-breakpoint
CREATE INDEX "check_runs_game_id_started_at_index" ON "check_runs" USING btree ("game_id","started_at");