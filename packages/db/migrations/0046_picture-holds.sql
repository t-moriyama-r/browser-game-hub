ALTER TABLE "check_runs" ADD COLUMN "hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "check_runs" ADD COLUMN "is_held" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "check_runs_hold_until_index" ON "check_runs" USING btree ("hold_until") WHERE "check_runs"."hold_until" is not null;