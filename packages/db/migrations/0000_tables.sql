CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"developer_id" uuid NOT NULL,
	"game_id" uuid NOT NULL,
	"secret_hash" text NOT NULL,
	"hint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"exposed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "api_keys_secretHash_unique" UNIQUE("secret_hash")
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"developer_id" uuid,
	"game_id" uuid,
	"subject_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "coin_lots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"coins" integer NOT NULL,
	"remaining" integer NOT NULL,
	"yen_per_coin" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"suspended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coin_lots_orderId_unique" UNIQUE("order_id"),
	CONSTRAINT "coin_lots_coins_check" CHECK ("coin_lots"."coins" > 0 and "coin_lots"."yen_per_coin" > 0),
	CONSTRAINT "coin_lots_remaining_check" CHECK ("coin_lots"."remaining" between 0 and "coin_lots"."coins")
);
--> statement-breakpoint
CREATE TABLE "coin_uses" (
	"order_id" uuid NOT NULL,
	"lot_id" uuid NOT NULL,
	"coins" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"refunded_at" timestamp with time zone,
	CONSTRAINT "coin_uses_order_id_lot_id_pk" PRIMARY KEY("order_id","lot_id"),
	CONSTRAINT "coin_uses_coins_check" CHECK ("coin_uses"."coins" > 0)
);
--> statement-breakpoint
CREATE TABLE "coin_wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"game_id" uuid,
	"is_test" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coin_wallets_userId_gameId_isTest_unique" UNIQUE NULLS NOT DISTINCT("user_id","game_id","is_test")
);
--> statement-breakpoint
CREATE TABLE "developers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"monthly_sales_limit" integer,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "developers_userId_unique" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "gacha_draws" (
	"order_id" uuid NOT NULL,
	"draw_index" integer NOT NULL,
	"item_id" uuid NOT NULL,
	"roll" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gacha_draws_order_id_draw_index_pk" PRIMARY KEY("order_id","draw_index"),
	CONSTRAINT "gacha_draws_roll_check" CHECK ("gacha_draws"."roll" between 0 and 99999)
);
--> statement-breakpoint
CREATE TABLE "game_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game_id" uuid NOT NULL,
	"cause" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviews" integer DEFAULT 0 NOT NULL,
	"reviewed_at" timestamp with time zone,
	"cost" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "game_checks_cause_check" CHECK ("game_checks"."cause" in ('sale', 'developer', 'page', 'reports')),
	CONSTRAINT "game_checks_status_check" CHECK ("game_checks"."status" in ('waiting', 'running', 'done', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "game_origins" (
	"game_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"url" text NOT NULL,
	"verified_at" timestamp with time zone,
	"checkout_mode" text DEFAULT 'popup' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "game_origins_game_id_origin_pk" PRIMARY KEY("game_id","origin"),
	CONSTRAINT "game_origins_checkout_mode_check" CHECK ("game_origins"."checkout_mode" in ('popup', 'page'))
);
--> statement-breakpoint
CREATE TABLE "game_pages" (
	"game_id" uuid PRIMARY KEY NOT NULL,
	"hash" text NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"failed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "games" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"developer_id" uuid NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"listing_url" text,
	"sales_stopped_at" timestamp with time zone,
	"sales_stopped_reason" text,
	"sales_stopped_by" text,
	"sales_reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "games_status_check" CHECK ("games"."status" in ('active', 'suspended')),
	CONSTRAINT "games_sales_stopped_check" CHECK (("games"."sales_stopped_at" is null) = ("games"."sales_stopped_by" is null) and "games"."sales_stopped_by" in ('reports', 'operator'))
);
--> statement-breakpoint
CREATE TABLE "item_consumptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"quantity_after" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_consumptions_playerId_idempotencyKey_unique" UNIQUE("player_id","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "item_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"player_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"remaining" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"suspended_at" timestamp with time zone,
	CONSTRAINT "item_grants_remaining_check" CHECK ("item_grants"."remaining" between 0 and "item_grants"."quantity"),
	CONSTRAINT "item_grants_quantity_check" CHECK ("item_grants"."quantity" > 0)
);
--> statement-breakpoint
CREATE TABLE "item_reports" (
	"order_id" uuid PRIMARY KEY NOT NULL,
	"product_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"symptom" text NOT NULL,
	"comment" text DEFAULT '' NOT NULL,
	"verdict" text,
	"status" text DEFAULT 'checking' NOT NULL,
	"cause" text,
	"content_hash" text,
	"automatic" boolean DEFAULT false NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	CONSTRAINT "item_reports_verdict_check" CHECK ("item_reports"."verdict" in ('works', 'broken', 'unsure')),
	CONSTRAINT "item_reports_status_check" CHECK ("item_reports"."status" in ('checking', 'answered', 'person', 'refunded', 'closed'))
);
--> statement-breakpoint
CREATE TABLE "items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game_id" uuid NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"consumable" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "items_gameId_key_unique" UNIQUE("game_id","key")
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"transaction_id" uuid NOT NULL,
	"account" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	CONSTRAINT "ledger_entries_amount_check" CHECK ("ledger_entries"."amount" <> 0)
);
--> statement-breakpoint
CREATE TABLE "ledger_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"order_id" uuid,
	"payout_id" uuid,
	"provider" text,
	"event_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_transactions_orderId_kind_unique" UNIQUE("order_id","kind"),
	CONSTRAINT "ledger_transactions_payoutId_kind_unique" UNIQUE("payout_id","kind"),
	CONSTRAINT "ledger_transactions_source_check" CHECK (("ledger_transactions"."order_id" is null) <> ("ledger_transactions"."payout_id" is null))
);
--> statement-breakpoint
CREATE TABLE "mails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"letter" jsonb NOT NULL,
	"key" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"reviewed_at" timestamp with time zone,
	CONSTRAINT "mails_key_unique" UNIQUE("key"),
	CONSTRAINT "mails_status_check" CHECK ("mails"."status" in ('waiting', 'sent', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "operator_passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"operator_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"counter" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "operator_tokens" (
	"hash" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"operator_id" uuid,
	"challenge" text,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "operator_tokens_kind_check" CHECK ("operator_tokens"."kind" in ('invite', 'challenge', 'session')),
	CONSTRAINT "operator_tokens_operator_check" CHECK ("operator_tokens"."kind" = 'challenge' or "operator_tokens"."operator_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "operators" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"user_id" uuid NOT NULL,
	"player_id" uuid,
	"product_version_id" uuid,
	"wallet_id" uuid,
	"draws" integer,
	"pay_with" text NOT NULL,
	"coins" integer,
	"amount" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"idempotency_key" text NOT NULL,
	"provider" text,
	"provider_reference" text,
	"checkout_action" jsonb,
	"checkout_started_at" timestamp with time zone,
	"checkout_expires_at" timestamp with time zone,
	"payment_id" text,
	"review_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	"refund_requested_at" timestamp with time zone,
	"refund_cause" text,
	"refunded_at" timestamp with time zone,
	CONSTRAINT "orders_userId_idempotencyKey_unique" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "orders_kind_check" CHECK (case "orders"."kind"
        when 'product' then num_nonnulls("orders"."player_id", "orders"."product_version_id") = 2 and "orders"."wallet_id" is null
        when 'coins' then num_nonnulls("orders"."player_id", "orders"."product_version_id") = 0 and "orders"."wallet_id" is not null and "orders"."pay_with" = 'direct'
        else false end),
	CONSTRAINT "orders_pay_with_check" CHECK ("orders"."pay_with" in ('direct', 'coin')),
	CONSTRAINT "orders_coins_check" CHECK (("orders"."kind" = 'coins' or "orders"."pay_with" = 'coin') = ("orders"."coins" is not null) and "orders"."coins" > 0),
	CONSTRAINT "orders_status_check" CHECK ("orders"."status" in ('created', 'paid', 'disputed', 'refunded', 'canceled')),
	CONSTRAINT "orders_amount_check" CHECK ("orders"."amount" > 0),
	CONSTRAINT "orders_test_check" CHECK (not "orders"."is_test" or num_nonnulls("orders"."provider", "orders"."payment_id") = 0),
	CONSTRAINT "orders_paid_check" CHECK (("orders"."status" in ('paid', 'disputed', 'refunded')) = ("orders"."paid_at" is not null)),
	CONSTRAINT "orders_refund_cause_check" CHECK ("orders"."refund_cause" in ('broken', 'operator', 'warning', 'mistake')),
	CONSTRAINT "orders_refunded_check" CHECK (("orders"."status" = 'refunded') = ("orders"."refunded_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "payout_accounts" (
	"developer_id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"reference" text NOT NULL,
	"country" text NOT NULL,
	"status" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payout_accounts_provider_reference_unique" UNIQUE("provider","reference"),
	CONSTRAINT "payout_accounts_status_check" CHECK ("payout_accounts"."status" in ('incomplete', 'ready', 'restricted'))
);
--> statement-breakpoint
CREATE TABLE "payout_items" (
	"entry_id" uuid PRIMARY KEY NOT NULL,
	"payout_id" uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"developer_id" uuid NOT NULL,
	"gross" bigint NOT NULL,
	"amount" bigint NOT NULL,
	"fee" bigint DEFAULT 0 NOT NULL,
	"refund_fees" bigint DEFAULT 0 NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"provider" text,
	"reference" text,
	"attempt" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "payouts_status_check" CHECK ("payouts"."status" in ('draft', 'approved', 'paid', 'failed')),
	CONSTRAINT "payouts_amount_check" CHECK ("payouts"."amount" > 0 and "payouts"."fee" >= 0 and "payouts"."refund_fees" >= 0 and "payouts"."gross" >= "payouts"."amount" + "payouts"."fee" + "payouts"."refund_fees")
);
--> statement-breakpoint
CREATE TABLE "players" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"is_test" boolean DEFAULT false NOT NULL,
	"consented_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone,
	"tokens_valid_from" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "players_gameId_userId_isTest_unique" UNIQUE("game_id","user_id","is_test")
);
--> statement-breakpoint
CREATE TABLE "product_checks" (
	"product_id" uuid PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"reason" text,
	"item" text,
	"missing" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"note" text,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"promise" text,
	"content_hash" text,
	"reported_hash" text,
	"hint" text,
	"checked_at" timestamp with time zone,
	"passed_at" timestamp with time zone,
	"asked_at" timestamp with time zone,
	"overruled" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"review_since" timestamp with time zone,
	"review_cause" text,
	"review_by" timestamp with time zone,
	CONSTRAINT "product_checks_status_check" CHECK ("product_checks"."status" in ('waiting', 'passed', 'stopped')),
	CONSTRAINT "product_checks_review_check" CHECK (("product_checks"."review_since" is null) = ("product_checks"."review_cause" is null))
);
--> statement-breakpoint
CREATE TABLE "product_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"product_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"currency" text NOT NULL,
	"definition" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_versions_productId_version_unique" UNIQUE("product_id","version")
);
--> statement-breakpoint
CREATE TABLE "products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"game_id" uuid NOT NULL,
	"key" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "products_gameId_key_unique" UNIQUE("game_id","key")
);
--> statement-breakpoint
CREATE TABLE "provider_events" (
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"type" text NOT NULL,
	"order_id" text,
	"payment_id" text NOT NULL,
	"amount" bigint,
	"currency" text,
	"status" text NOT NULL,
	"reason" text,
	"reviewed_at" timestamp with time zone,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_events_provider_event_id_pk" PRIMARY KEY("provider","event_id")
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"reset_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_accounts_provider_accountId_unique" UNIQUE("provider","account_id")
);
--> statement-breakpoint
CREATE TABLE "user_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_sessions_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text,
	"email_verified" boolean DEFAULT false NOT NULL,
	"birth_date" date,
	"status" text DEFAULT 'active' NOT NULL,
	"purchases_blocked_at" timestamp with time zone,
	"mail_blocked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_status_check" CHECK ("users"."status" in ('active', 'suspended')),
	CONSTRAINT "users_deleted_check" CHECK ("users"."deleted_at" is null or num_nonnulls("users"."email", "users"."birth_date") = 0)
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coin_lots" ADD CONSTRAINT "coin_lots_wallet_id_coin_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."coin_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coin_lots" ADD CONSTRAINT "coin_lots_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coin_uses" ADD CONSTRAINT "coin_uses_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coin_uses" ADD CONSTRAINT "coin_uses_lot_id_coin_lots_id_fk" FOREIGN KEY ("lot_id") REFERENCES "public"."coin_lots"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coin_wallets" ADD CONSTRAINT "coin_wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coin_wallets" ADD CONSTRAINT "coin_wallets_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "developers" ADD CONSTRAINT "developers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gacha_draws" ADD CONSTRAINT "gacha_draws_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gacha_draws" ADD CONSTRAINT "gacha_draws_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_checks" ADD CONSTRAINT "game_checks_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_origins" ADD CONSTRAINT "game_origins_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "game_pages" ADD CONSTRAINT "game_pages_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "games" ADD CONSTRAINT "games_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_consumptions" ADD CONSTRAINT "item_consumptions_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_consumptions" ADD CONSTRAINT "item_consumptions_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_grants" ADD CONSTRAINT "item_grants_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_grants" ADD CONSTRAINT "item_grants_item_id_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_grants" ADD CONSTRAINT "item_grants_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_reports" ADD CONSTRAINT "item_reports_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_reports" ADD CONSTRAINT "item_reports_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "item_reports" ADD CONSTRAINT "item_reports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "items" ADD CONSTRAINT "items_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_transaction_id_ledger_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."ledger_transactions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transactions" ADD CONSTRAINT "ledger_transactions_provider_event_id_provider_events_provider_event_id_fk" FOREIGN KEY ("provider","event_id") REFERENCES "public"."provider_events"("provider","event_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mails" ADD CONSTRAINT "mails_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_passkeys" ADD CONSTRAINT "operator_passkeys_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operator_tokens" ADD CONSTRAINT "operator_tokens_operator_id_operators_id_fk" FOREIGN KEY ("operator_id") REFERENCES "public"."operators"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_player_id_players_id_fk" FOREIGN KEY ("player_id") REFERENCES "public"."players"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_product_version_id_product_versions_id_fk" FOREIGN KEY ("product_version_id") REFERENCES "public"."product_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_wallet_id_coin_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."coin_wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_accounts" ADD CONSTRAINT "payout_accounts_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_items" ADD CONSTRAINT "payout_items_entry_id_ledger_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payout_items" ADD CONSTRAINT "payout_items_payout_id_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "players" ADD CONSTRAINT "players_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "players" ADD CONSTRAINT "players_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_checks" ADD CONSTRAINT "product_checks_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_versions" ADD CONSTRAINT "product_versions_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_game_id_games_id_fk" FOREIGN KEY ("game_id") REFERENCES "public"."games"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_accounts" ADD CONSTRAINT "user_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_sessions" ADD CONSTRAINT "user_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_keys_game_id_index" ON "api_keys" USING btree ("game_id");--> statement-breakpoint
CREATE INDEX "audit_logs_game_id_created_at_index" ON "audit_logs" USING btree ("game_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_logs_created_at_index" ON "audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "coin_lots_wallet_id_expires_at_index" ON "coin_lots" USING btree ("wallet_id","expires_at");--> statement-breakpoint
CREATE INDEX "coin_uses_lot_id_index" ON "coin_uses" USING btree ("lot_id");--> statement-breakpoint
CREATE UNIQUE INDEX "game_checks_game_id_index" ON "game_checks" USING btree ("game_id") WHERE status = 'waiting';--> statement-breakpoint
CREATE INDEX "game_checks_status_next_attempt_at_index" ON "game_checks" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "game_checks_reviewed_at_index" ON "game_checks" USING btree ("reviewed_at");--> statement-breakpoint
CREATE INDEX "games_developer_id_index" ON "games" USING btree ("developer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "item_grants_order_id_item_id_index" ON "item_grants" USING btree ("order_id","item_id");--> statement-breakpoint
CREATE INDEX "item_grants_player_id_item_id_index" ON "item_grants" USING btree ("player_id","item_id");--> statement-breakpoint
CREATE INDEX "item_reports_product_id_created_at_index" ON "item_reports" USING btree ("product_id","created_at");--> statement-breakpoint
CREATE INDEX "item_reports_user_id_created_at_index" ON "item_reports" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "item_reports_status_index" ON "item_reports" USING btree ("status");--> statement-breakpoint
CREATE INDEX "item_reports_answered_at_index" ON "item_reports" USING btree ("answered_at");--> statement-breakpoint
CREATE INDEX "ledger_entries_account_index" ON "ledger_entries" USING btree ("account");--> statement-breakpoint
CREATE INDEX "ledger_entries_transaction_id_index" ON "ledger_entries" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "mails_status_next_attempt_at_index" ON "mails" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "operator_passkeys_operator_id_index" ON "operator_passkeys" USING btree ("operator_id");--> statement-breakpoint
CREATE INDEX "operator_tokens_expires_at_index" ON "operator_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "orders_player_id_index" ON "orders" USING btree ("player_id");--> statement-breakpoint
CREATE INDEX "orders_user_id_created_at_index" ON "orders" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_provider_payment_id_index" ON "orders" USING btree ("provider","payment_id");--> statement-breakpoint
CREATE INDEX "payout_items_payout_id_index" ON "payout_items" USING btree ("payout_id");--> statement-breakpoint
CREATE INDEX "payouts_developer_id_created_at_index" ON "payouts" USING btree ("developer_id","created_at");--> statement-breakpoint
CREATE INDEX "players_user_id_index" ON "players" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "product_checks_review_since_index" ON "product_checks" USING btree ("review_since");--> statement-breakpoint
CREATE INDEX "provider_events_order_id_status_index" ON "provider_events" USING btree ("order_id","status");--> statement-breakpoint
CREATE INDEX "provider_events_payment_id_status_index" ON "provider_events" USING btree ("payment_id","status");--> statement-breakpoint
CREATE INDEX "user_accounts_user_id_index" ON "user_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "user_sessions_user_id_index" ON "user_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verifications_identifier_index" ON "verifications" USING btree ("identifier");