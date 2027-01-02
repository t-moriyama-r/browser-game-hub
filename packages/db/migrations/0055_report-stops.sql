ALTER TABLE "service_stops" DROP CONSTRAINT "service_stops_target_check";--> statement-breakpoint
DROP INDEX "provider_events_received_at_index";--> statement-breakpoint
CREATE INDEX "provider_events_received_at_index" ON "provider_events" USING btree ("received_at") WHERE "provider_events"."type" in ('payment.disputed', 'payment.fraud_warning');--> statement-breakpoint
ALTER TABLE "service_stops" ADD CONSTRAINT "service_stops_target_check" CHECK ("service_stops"."target" in ('purchases', 'newcomers', 'signups'));