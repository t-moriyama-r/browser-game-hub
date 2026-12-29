CREATE TABLE "stopped_cards" (
	"order_id" uuid PRIMARY KEY NOT NULL,
	"mark" text,
	"lost_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "card_mark" text;--> statement-breakpoint
ALTER TABLE "stopped_cards" ADD CONSTRAINT "stopped_cards_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stopped_cards_mark_index" ON "stopped_cards" USING btree ("mark");--> statement-breakpoint
CREATE INDEX "orders_card_mark_index" ON "orders" USING btree ("card_mark") WHERE "orders"."card_mark" is not null;