CREATE TABLE "file_watches" (
	"product_id" uuid PRIMARY KEY NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb,
	"proven_hash" text,
	"promise" text,
	"ok_at" timestamp with time zone DEFAULT now() NOT NULL,
	"gone_at" timestamp with time zone,
	"pending_at" timestamp with time zone,
	"found" text,
	"tried" text,
	"refused" text,
	"is_wanted" boolean DEFAULT false NOT NULL,
	"stopped_at" timestamp with time zone,
	"counted_from" timestamp with time zone,
	"told_at" timestamp with time zone,
	"next_look_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "game_checks" DROP CONSTRAINT "game_checks_cause_check";--> statement-breakpoint
ALTER TABLE "file_watches" ADD CONSTRAINT "file_watches_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "file_watches_next_look_at_index" ON "file_watches" USING btree ("next_look_at");--> statement-breakpoint
ALTER TABLE "game_checks" ADD CONSTRAINT "game_checks_cause_check" CHECK ("game_checks"."cause" in ('sale', 'developer', 'page', 'reports', 'files'));