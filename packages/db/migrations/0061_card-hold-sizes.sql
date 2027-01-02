ALTER TABLE "card_holds" ADD COLUMN "size" integer;--> statement-breakpoint
-- これまでの枠は、買った品の額だけを押さえてある。
UPDATE "card_holds" h SET "size" = (SELECT sum(o."amount") FROM "orders" o WHERE o."hold_id" = h."id");--> statement-breakpoint
ALTER TABLE "card_holds" ALTER COLUMN "size" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "card_holds" ADD COLUMN "usable_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "card_holds" ADD COLUMN "browser_mark" text;--> statement-breakpoint
ALTER TABLE "card_holds" ADD COLUMN "card_marks" text[];--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "proven_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "hold_size" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "is_from_hold" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "card_holds" ADD CONSTRAINT "card_holds_size_check" CHECK ("card_holds"."size" > 0 and "card_holds"."amount" <= "card_holds"."size");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_hold_size_check" CHECK ("orders"."hold_size" is null or ("orders"."hold_size" >= "orders"."amount" and not "orders"."is_from_hold" and not "orders"."is_test"));