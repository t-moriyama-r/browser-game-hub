ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_orderId_kind_unique";--> statement-breakpoint
ALTER TABLE "payouts" DROP CONSTRAINT "payouts_amount_check";--> statement-breakpoint
ALTER TABLE "provider_events" ADD COLUMN "occurred_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transactions_sale_unique" ON "ledger_transactions" USING btree ("order_id") WHERE kind = 'sale';--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_orderId_kind_eventId_unique" UNIQUE("order_id","kind","event_id");--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_amount_check" CHECK ("payouts"."amount" > 0 and "payouts"."fee" >= 0 and greatest("payouts"."gross", 0) >= "payouts"."amount" + "payouts"."fee" + "payouts"."refund_fees");