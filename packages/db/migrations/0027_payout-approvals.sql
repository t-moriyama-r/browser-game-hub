CREATE TABLE "payout_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payout_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"operator_id" uuid NOT NULL,
	"statement" text NOT NULL,
	"passkey_id" text NOT NULL,
	"client_data" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"signature" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_approvals_payoutId_attempt_unique" UNIQUE("payout_id","attempt")
);
--> statement-breakpoint
CREATE TABLE "payout_runs" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"is_stopped" boolean NOT NULL,
	CONSTRAINT "payout_runs_single_check" CHECK ("payout_runs"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "refund_approvals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"operator_id" uuid NOT NULL,
	"statement" text NOT NULL,
	"list" jsonb NOT NULL,
	"passkey_id" text NOT NULL,
	"client_data" text NOT NULL,
	"authenticator_data" text NOT NULL,
	"signature" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "refund_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "refund_wait" jsonb;--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "note" text;--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "waits_for" jsonb;--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "expected" jsonb;--> statement-breakpoint
ALTER TABLE "payout_approvals" ADD CONSTRAINT "payout_approvals_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_approvals" ADD CONSTRAINT "payout_approvals_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_approvals" ADD CONSTRAINT "refund_approvals_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- 自動の返金は、これからは注文の「頼まれた時刻」を見て進める。前の版が頼み終えていない分を、続きに入れる。
UPDATE "orders" SET "refund_requested_at" = now(), "refund_cause" = coalesce("orders"."refund_cause", 'broken')
  FROM "item_reports" r
  WHERE r."order_id" = "orders"."id" AND r."status" = 'refunded' AND r."automatic"
    AND "orders"."status" = 'paid' AND "orders"."refund_requested_at" IS NULL;
--> statement-breakpoint
-- だれが何を承認したかの記録なので、あとから変えられないようにする。
CREATE TRIGGER payout_approvals_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON payout_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
--> statement-breakpoint
CREATE TRIGGER refund_approvals_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON refund_approvals
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();
