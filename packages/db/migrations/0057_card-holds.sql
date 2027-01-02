CREATE TABLE "card_holds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"payment_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"amount" integer,
	"currency" text,
	"held_at" timestamp with time zone NOT NULL,
	"hold_until" timestamp with time zone NOT NULL,
	"close_by" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"told_at" timestamp with time zone,
	CONSTRAINT "card_holds_provider_paymentId_unique" UNIQUE("provider","payment_id"),
	CONSTRAINT "card_holds_status_check" CHECK ("card_holds"."status" in ('open', 'closing', 'captured', 'released', 'expired')),
	CONSTRAINT "card_holds_closed_check" CHECK (("card_holds"."status" = 'open') = ("card_holds"."closed_at" is null)
        and ("card_holds"."closed_at" is null) = ("card_holds"."amount" is null)
        and ("card_holds"."amount" is null) = ("card_holds"."currency" is null) and "card_holds"."amount" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_status_check";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "hold_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "held_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "card_holds_close_by_index" ON "card_holds" USING btree ("close_by") WHERE "card_holds"."status" in ('open', 'closing');--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_hold_id_card_holds_id_fk" FOREIGN KEY ("hold_id") REFERENCES "public"."card_holds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "orders_hold_id_index" ON "orders" USING btree ("hold_id") WHERE "orders"."hold_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_held_at_index" ON "orders" USING btree ("held_at") WHERE "orders"."status" = 'checking';--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_held_check" CHECK (("orders"."hold_id" is null) = ("orders"."held_at" is null)
        and ("orders"."status" <> 'checking' or "orders"."hold_id" is not null)
        and ("orders"."hold_id" is null or ("orders"."payment_id" is not null and not "orders"."is_test")));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_status_check" CHECK ("orders"."status" in ('created', 'checking', 'paid', 'disputed', 'refunded', 'canceled'));