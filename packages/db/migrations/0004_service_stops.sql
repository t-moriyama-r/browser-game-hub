CREATE TABLE "service_stops" (
	"target" text PRIMARY KEY NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_stops_target_check" CHECK ("service_stops"."target" in ('purchases', 'signups'))
);
