CREATE TABLE "developer_passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"developer_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"counter" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "developer_tokens" (
	"hash" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"developer_id" uuid NOT NULL,
	"challenge" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "developer_tokens_kind_check" CHECK ("developer_tokens"."kind" in ('challenge', 'setup', 'confirmed') and ("developer_tokens"."kind" = 'challenge') = ("developer_tokens"."challenge" is not null))
);
--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD COLUMN "bank_id" text;--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD COLUMN "bank_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD COLUMN "bank_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD COLUMN "bank_change" text;--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD COLUMN "bank_holder" text;--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD COLUMN "bank_change_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "payouts" ADD COLUMN "bank_id" text;--> statement-breakpoint
ALTER TABLE "developer_passkeys" ADD CONSTRAINT "developer_passkeys_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "developer_tokens" ADD CONSTRAINT "developer_tokens_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "developer_passkeys_developer_id_index" ON "developer_passkeys" USING btree ("developer_id");--> statement-breakpoint
CREATE INDEX "developer_tokens_expires_at_index" ON "developer_tokens" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD CONSTRAINT "payout_accounts_bank_change_check" CHECK ("payout_accounts"."bank_change" in ('confirmed', 'requested', 'allowed', 'held', 'reopened') and ("payout_accounts"."bank_change" is null) = ("payout_accounts"."bank_change_since" is null));