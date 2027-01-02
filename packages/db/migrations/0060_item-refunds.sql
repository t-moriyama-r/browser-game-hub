ALTER TABLE "orders" DROP CONSTRAINT "orders_returned_amount_check";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_returned_amount_check" CHECK ("orders"."returned_amount" is null or ("orders"."status" = 'refunded' and "orders"."refund_method" is null
        and "orders"."returned_amount" >= 0 and "orders"."returned_amount" < "orders"."amount"));