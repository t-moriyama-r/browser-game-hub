ALTER TABLE "orders" ADD COLUMN "payout_hold" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payout_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payout_released_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "orders_payout_held_at_index" ON "orders" USING btree ("payout_held_at") WHERE "orders"."payout_hold" is not null and "orders"."payout_released_at" is null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_payout_hold_check" CHECK (("orders"."payout_hold" is not null and "orders"."payout_held_at" is not null
          and "orders"."payout_hold" in ('many_sales', 'one_member', 'stopped'))
        or num_nonnulls("orders"."payout_hold", "orders"."payout_held_at", "orders"."payout_released_at") = 0);