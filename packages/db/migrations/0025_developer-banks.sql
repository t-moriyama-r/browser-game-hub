CREATE TABLE "developer_banks" (
	"developer_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"fingerprint" text NOT NULL,
	"left_at" timestamp with time zone,
	CONSTRAINT "developer_banks_developer_id_provider_fingerprint_pk" PRIMARY KEY("developer_id","provider","fingerprint")
);
--> statement-breakpoint
ALTER TABLE "developer_banks" ADD CONSTRAINT "developer_banks_developer_id_developers_id_fk" FOREIGN KEY ("developer_id") REFERENCES "public"."developers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "developer_banks_provider_fingerprint_index" ON "developer_banks" USING btree ("provider","fingerprint");