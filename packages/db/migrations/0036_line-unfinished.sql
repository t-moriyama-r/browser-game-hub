ALTER TABLE "line_revocations" ADD COLUMN "due_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "line_revocations" ADD COLUMN "holder" text;