ALTER TABLE "ledger_transactions" DROP CONSTRAINT "ledger_transactions_payoutId_kind_unique";--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD COLUMN "attempt" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transactions_settlement_unique" ON "ledger_transactions" USING btree ("payout_id") WHERE kind = 'settlement';--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_payoutId_kind_attempt_unique" UNIQUE("payout_id","kind","attempt");