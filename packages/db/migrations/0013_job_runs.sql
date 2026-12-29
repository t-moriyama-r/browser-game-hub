CREATE TABLE "job_runs" (
	"job" text NOT NULL,
	"period" date NOT NULL,
	"finished_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "job_runs_job_period_pk" PRIMARY KEY("job","period")
);
