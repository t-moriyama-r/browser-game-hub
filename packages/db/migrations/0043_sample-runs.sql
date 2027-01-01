CREATE TABLE "sample_runs" (
	"name" text PRIMARY KEY NOT NULL,
	"ran_at" timestamp with time zone NOT NULL,
	"works" boolean NOT NULL,
	"told_at" timestamp with time zone
);
