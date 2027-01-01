CREATE TABLE "card_removals" (
	"customer" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"tried_at" timestamp with time zone DEFAULT now() NOT NULL,
	"told_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "saved_card_browsers" (
	"customer" text NOT NULL,
	"mark" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_card_browsers_customer_mark_pk" PRIMARY KEY("customer","mark")
);
--> statement-breakpoint
CREATE TABLE "saved_cards" (
	"customer" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"user_id" uuid NOT NULL,
	"terms_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "saved_cards_userId_unique" UNIQUE("user_id")
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "card_use" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "saved_customer" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "new_customer" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "browser_mark" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "authentication" text;--> statement-breakpoint
ALTER TABLE "saved_card_browsers" ADD CONSTRAINT "saved_card_browsers_customer_saved_cards_customer_fk" FOREIGN KEY ("customer") REFERENCES "public"."saved_cards"("customer") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_cards" ADD CONSTRAINT "saved_cards_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "orders_saved_customer_index" ON "orders" USING btree ("saved_customer") WHERE "orders"."saved_customer" is not null;--> statement-breakpoint
CREATE INDEX "orders_new_customer_index" ON "orders" USING btree ("new_customer") WHERE "orders"."new_customer" is not null;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_card_use_check" CHECK ("orders"."card_use" in ('offer', 'saved'));