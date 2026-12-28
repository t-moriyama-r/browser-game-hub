CREATE TABLE "operator_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"alert" jsonb NOT NULL,
	"batch" uuid,
	"status" text DEFAULT 'waiting' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "operator_alerts_status_check" CHECK ("operator_alerts"."status" in ('waiting', 'sent'))
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "keep_dismissed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "product_checks" ADD COLUMN "reminded_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "operator_alerts_status_next_attempt_at_index" ON "operator_alerts" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "operator_alerts_batch_index" ON "operator_alerts" USING btree ("batch");