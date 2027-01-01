ALTER TABLE "orders" DROP CONSTRAINT "orders_status_check";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "decide_by" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "decision" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "orders_decide_by_index" ON "orders" USING btree ("decide_by") WHERE "orders"."status" = 'checking';--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_decision_check" CHECK ("orders"."decision" in ('capture', 'release') and ("orders"."decision" is null) = ("orders"."decided_at" is null));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_held_check" CHECK (("orders"."status" <> 'checking' or "orders"."held_at" is not null)
        and ("orders"."held_at" is null or ("orders"."decide_by" is not null and "orders"."hold_until" is not null
          and "orders"."payment_id" is not null and not "orders"."is_test")));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_status_check" CHECK ("orders"."status" in ('created', 'checking', 'paid', 'disputed', 'refunded', 'canceled'));